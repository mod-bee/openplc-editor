/**
 * Map a strucpp `.stlib` archive into the editor's `SystemLibrary` shape.
 *
 * `.stlib` archives carry IEC 61131-3 library metadata in a compact,
 * compiler-oriented form (manifest + sources + codegen). The editor's
 * library tree, by contrast, expects each library as a flat list of
 * `SystemLibraryPou` entries with input/output/local variables and a
 * single concrete or generic type per pin. This module is the boundary:
 * it walks one manifest and produces one `SystemLibrary` ready for
 * dispatch into the Zustand library slice.
 *
 * Type encoding:
 *   - Concrete IEC types (`INT`, `BOOL`, `REAL`, …) become
 *     `{ definition: 'base-type', value }`.
 *   - Generic markers (`ANY`, `ANY_NUM`, `ANY_INT`, `ANY_REAL`, `ANY_BIT`,
 *     `ANY_STRING`, `ANY_ELEMENTARY`, `ANY_DATE`, `ANY_CHAR`, `ANY_CHARS`,
 *     `ANY_INTEGRAL`, `ANY_SIGNED`, `ANY_UNSIGNED`, `ANY_MAGNITUDE`)
 *     become `{ definition: 'generic-type', value }`. Tooling unifies
 *     identical generic names across params and the return type at
 *     instantiation — see strucpp's library-manifest docstring.
 *   - Anything else falls through as `'derived-type'`. In practice the
 *     bundled libs only mix concrete + generic, but the fallback keeps
 *     user-installed .stlibs (future library manager) working when they
 *     reference local STRUCT/ENUM names.
 *
 * Function shape:
 *   `.stlib` functions carry `parameters[]` + `returnType`. We synthesize
 *   a synthetic `OUT` output variable from `returnType` so consumers
 *   can render functions like ADD with two input pins and one output
 *   pin without special-casing function vs. function-block. The
 *   `variadic` flag flows through as `extensible: true` for the same
 *   reason — block-rendering code already understands extensible.
 *
 * Function-block shape:
 *   inputs/outputs/inouts arrays in `.stlib` map directly. `inout`
 *   parameters become class `'inOut'` (camel-case the editor uses).
 */

import { isValidIecIdentifier } from '@root/middleware/shared/utils/ethercat/softmotion-axis-naming'
import {
  isUnusablePou,
  type LibraryPouRequirements,
  libraryPouRequirements,
  plcUnusablePous,
} from '@root/middleware/shared/utils/library/pou-requirements'

import type { StlibArchiveDTO, StlibMethodDTO, StlibPinDTO } from '../../middleware/shared/ports/library-port'
import type {
  SystemLibrary,
  SystemLibraryEnum,
  SystemLibraryEnumMember,
  SystemLibraryInterface,
  SystemLibraryMethod,
  SystemLibraryPou,
  SystemLibraryStruct,
  SystemLibraryStructField,
  SystemLibraryVariable,
} from '../../middleware/shared/ports/library-types'
import type { PLCDataType, PLCVariableType } from '../../middleware/shared/ports/types'

const GENERIC_TYPE_NAMES = new Set([
  'ANY',
  'ANY_NUM',
  'ANY_INT',
  'ANY_REAL',
  'ANY_BIT',
  'ANY_STRING',
  'ANY_ELEMENTARY',
  'ANY_DATE',
  'ANY_CHAR',
  'ANY_CHARS',
  'ANY_INTEGRAL',
  'ANY_SIGNED',
  'ANY_UNSIGNED',
  'ANY_MAGNITUDE',
])

const BASE_TYPE_NAMES = new Set([
  'BOOL',
  'BYTE',
  'WORD',
  'DWORD',
  'LWORD',
  '__XWORD',
  'SINT',
  'INT',
  'DINT',
  'LINT',
  'USINT',
  'UINT',
  'UDINT',
  'ULINT',
  'REAL',
  'LREAL',
  'TIME',
  'DATE',
  'TOD',
  'DT',
  'STRING',
  'WSTRING',
])

function typeRef(typeName: string): SystemLibraryVariable['type'] {
  if (GENERIC_TYPE_NAMES.has(typeName)) {
    return { definition: 'generic-type', value: typeName }
  }
  if (BASE_TYPE_NAMES.has(typeName)) {
    return { definition: 'base-type', value: typeName }
  }
  return { definition: 'derived-type', value: typeName }
}

/**
 * A pin's name as the library's author spelled it (`myPin`, not strucpp's
 * folded `MYPIN`), the way a pin of the project's own blocks keeps its case.
 * IEC 61131-3 names are not case-sensitive (6.1.2), so the generated call and
 * the debugger find the same variable either way. Block and type names stay
 * folded: projects store them and look them up by that spelling.
 */
const pinName = (pin: StlibPinDTO): string => pin.displayName ?? pin.name

/** Every IEC 61131-3 elementary type (Table 10), which a struct member of the library may have. */
const ELEMENTARY_TYPE_NAMES = new Set([
  ...BASE_TYPE_NAMES,
  'LTIME',
  'LDATE',
  'LTOD',
  'LDT',
  'TIME_OF_DAY',
  'DATE_AND_TIME',
  'LTIME_OF_DAY',
  'LDATE_AND_TIME',
  'CHAR',
  'WCHAR',
])

type LibraryTypeDTO = StlibArchiveDTO['manifest']['types'][number]

/** A struct member as `toDataTypes` reads it: `dimensions` (`start..end` each) only for an inline array. */
export interface LibraryFieldDTO {
  name: string
  type: string
  displayName?: string
  elementTypeName?: string
  dimensions?: string[]
}

/** An enumeration member as `toDataTypes` reads it: `value` is the explicit value as ST text. */
interface LibraryMemberDTO {
  name: string
  displayName?: string
  value?: string
}

/** `record[key]` when it is a string, else undefined. */
function stringField(record: object, key: string): string | undefined {
  const value: unknown = key in record ? Reflect.get(record, key) : undefined
  return typeof value === 'string' ? value : undefined
}

/**
 * A manifest struct field in `LibraryFieldDTO` shape; null when it is not an object, has no name or type, or holds a
 * pointer or a reference.
 */
export function readField(field: unknown): LibraryFieldDTO | null {
  if (typeof field !== 'object' || field === null || isReferenceField(field)) return null
  const name = stringField(field, 'name')
  const type = stringField(field, 'type')
  if (name === undefined || type === undefined) return null
  const displayName = stringField(field, 'displayName')
  const elementTypeName = stringField(field, 'elementTypeName')
  const dimensions = arrayDimensionRanges('arrayDimensions' in field ? field.arrayDimensions : undefined)
  return {
    name,
    type,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(elementTypeName !== undefined && dimensions !== null ? { elementTypeName, dimensions } : {}),
  }
}

/** A manifest enumeration member in `LibraryMemberDTO` shape; null when it is not an object or has no name. */
function readMember(member: unknown): LibraryMemberDTO | null {
  if (typeof member !== 'object' || member === null) return null
  const name = stringField(member, 'name')
  if (name === undefined) return null
  const displayName = stringField(member, 'displayName')
  const value = stringField(member, 'value')
  return {
    name,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(value !== undefined ? { value } : {}),
  }
}

/** A library struct member's type in the project's shape: elementary, a named type, or an inline array. */
function fieldType(field: LibraryFieldDTO): PLCVariableType {
  const named = (name: string) =>
    ELEMENTARY_TYPE_NAMES.has(name.toUpperCase())
      ? { definition: 'base-type' as const, value: name.toUpperCase() }
      : { definition: 'user-data-type' as const, value: name }
  if (field.elementTypeName !== undefined && field.dimensions !== undefined) {
    const dimensions = field.dimensions.map((dimension) => ({ dimension }))
    return {
      definition: 'array',
      value: `ARRAY [${field.dimensions.join(', ')}] OF ${field.elementTypeName}`,
      data: { baseType: named(field.elementTypeName), dimensions },
    }
  }
  return named(field.type)
}

/**
 * The library's STRUCT and enumerated types as project data types (see `SystemLibrary.dataTypes`), names
 * as the library declared them. An alias has no members to walk, so it is left out: a value of one is a
 * single leaf either way.
 */
function toDataTypes(types: readonly LibraryTypeDTO[]): PLCDataType[] {
  const out: PLCDataType[] = []
  for (const type of types) {
    if (type.kind === 'struct' && Array.isArray(type.fields)) {
      out.push({
        name: type.displayName ?? type.name,
        derivation: 'structure',
        variable: arrayOrEmpty(type.fields)
          .map(readField)
          .filter((field): field is LibraryFieldDTO => field !== null)
          .map((field) => ({ name: field.displayName ?? field.name, type: fieldType(field) })),
      })
    } else if (type.kind === 'enum' && Array.isArray(type.members)) {
      out.push({
        name: type.displayName ?? type.name,
        derivation: 'enumerated',
        ...(type.baseType !== undefined ? { baseType: type.baseType } : {}),
        values: arrayOrEmpty(type.members)
          .map(readMember)
          .filter((member): member is LibraryMemberDTO => member !== null)
          .map((member) => {
            const description = member.displayName ?? member.name
            return member.value !== undefined ? { description, value: member.value } : { description }
          }),
      })
    }
  }
  return out
}

type StructElementType = { definition: 'base-type' | 'user-data-type'; value: string }

/** A struct field or array element type: an IEC base type, else a user data type. */
function structElementType(typeName: string): StructElementType {
  return BASE_TYPE_NAMES.has(typeName.toUpperCase())
    ? { definition: 'base-type', value: typeName }
    : { definition: 'user-data-type', value: typeName }
}

/** The `start..end` text of each manifest array dimension, or null when any bound is not an integer. */
function arrayDimensionRanges(dimensions: unknown): string[] | null {
  if (!Array.isArray(dimensions) || dimensions.length === 0) return null
  const entries: readonly unknown[] = dimensions
  const ranges: string[] = []
  for (const dimension of entries) {
    if (typeof dimension !== 'object' || dimension === null) return null
    const start: unknown = 'start' in dimension ? dimension.start : undefined
    const end: unknown = 'end' in dimension ? dimension.end : undefined
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null
    ranges.push(`${String(start)}..${String(end)}`)
  }
  return ranges
}

/** True when a manifest field holds a pointer or a reference, itself or as its array elements. */
function isReferenceField(field: object): boolean {
  const kind: unknown = 'referenceKind' in field ? field.referenceKind : undefined
  const chain: unknown = 'referenceChain' in field ? field.referenceChain : undefined
  const elementChain: unknown = 'elementReferenceChain' in field ? field.elementReferenceChain : undefined
  return (
    kind !== undefined ||
    (Array.isArray(chain) && chain.length > 0) ||
    (Array.isArray(elementChain) && elementChain.length > 0)
  )
}

/**
 * A manifest struct field as a `SystemLibraryStructField`, or null when it is not an object, holds a pointer or a
 * reference, its name is not an IEC identifier, its type is not a non-empty string, or its array shape is incomplete.
 */
function structField(field: unknown): SystemLibraryStructField | null {
  if (typeof field !== 'object' || field === null || isReferenceField(field)) return null
  const name: unknown = 'name' in field ? field.name : undefined
  const type: unknown = 'type' in field ? field.type : undefined
  if (typeof name !== 'string' || !isValidIecIdentifier(name)) return null
  if (typeof type !== 'string' || type === '') return null
  const dimensions: unknown = 'arrayDimensions' in field ? field.arrayDimensions : undefined
  if (dimensions === undefined) return { name, type: structElementType(type) }

  const elementTypeName: unknown = 'elementTypeName' in field ? field.elementTypeName : undefined
  const ranges = arrayDimensionRanges(dimensions)
  if (typeof elementTypeName !== 'string' || elementTypeName === '' || ranges === null) return null
  return {
    name,
    type: {
      definition: 'array',
      value: `ARRAY[${ranges.join(', ')}] OF ${elementTypeName}`,
      data: {
        baseType: structElementType(elementTypeName),
        dimensions: ranges.map((dimension) => ({ dimension })),
      },
    },
  }
}

/** `value` when it is an array, else an empty list: a manifest container read from disk may hold anything. */
function arrayOrEmpty(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

/** The manifest's STRUCT types, each with only the fields `structField` accepts. */
function libraryStructs(types: StlibArchiveDTO['manifest']['types']): SystemLibraryStruct[] {
  return types
    .filter((type) => type.kind === 'struct')
    .map((type) => ({
      name: type.name,
      fields: arrayOrEmpty(type.fields)
        .map(structField)
        .filter((field): field is SystemLibraryStructField => field !== null),
    }))
}

/** The digits pattern and the `BigInt` prefix of each IEC integer literal base, keyed by the base as written. */
const IEC_INTEGER_BASES = new Map<string, { digits: RegExp; prefix: string }>([
  ['2', { digits: /^[01](?:_?[01])*$/, prefix: '0b' }],
  ['8', { digits: /^[0-7](?:_?[0-7])*$/, prefix: '0o' }],
  ['10', { digits: /^[0-9](?:_?[0-9])*$/, prefix: '' }],
  ['16', { digits: /^[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/, prefix: '0x' }],
])

/**
 * An IEC integer literal (optional sign, decimal or `2#`, `8#`, `16#` digits, single underscores between digits) as a
 * safe integer, or null when the text is not one.
 */
function iecIntegerValue(text: string): number | null {
  const match = /^([+-]?)(?:(2|8|16)#)?(.+)$/.exec(text)
  if (match === null) return null
  const [, sign, radix = '10', digits] = match
  const base = IEC_INTEGER_BASES.get(radix)
  if (base === undefined || !base.digits.test(digits)) return null
  const magnitude = BigInt(`${base.prefix}${digits.replace(/_/g, '')}`)
  const value = sign === '-' ? -magnitude : magnitude
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) return null
  return Number(value)
}

/**
 * A manifest enumeration's members, each valued as declared or as the previous value plus one (0 first); empty when an
 * entry or a value cannot be read. Members not named by an IEC identifier are dropped after valuing.
 */
function enumMembers(members: readonly unknown[]): SystemLibraryEnumMember[] {
  const valued: Array<{ name: unknown; value: number }> = []
  let previous = -1
  for (const member of members) {
    if (typeof member !== 'object' || member === null) return []
    const declared: unknown = 'value' in member ? member.value : undefined
    let value = previous + 1
    if (declared !== undefined) {
      const read = typeof declared === 'string' ? iecIntegerValue(declared) : null
      if (read === null) return []
      value = read
    }
    if (!Number.isSafeInteger(value)) return []
    valued.push({ name: 'name' in member ? member.name : undefined, value })
    previous = value
  }
  return valued.filter(
    (member): member is SystemLibraryEnumMember => typeof member.name === 'string' && isValidIecIdentifier(member.name),
  )
}

/** The manifest's enumerated types, each with the members `enumMembers` gives. */
function libraryEnums(types: StlibArchiveDTO['manifest']['types']): SystemLibraryEnum[] {
  return types
    .filter((type) => type.kind === 'enum')
    .map((type) => ({ name: type.name, members: enumMembers(arrayOrEmpty(type.members)) }))
}

function classFromDirection(d: 'input' | 'output' | 'inout'): SystemLibraryVariable['class'] {
  if (d === 'inout') return 'inOut'
  return d
}

/** A method prototype, its parameters as pins. */
function toMethod(method: StlibMethodDTO): SystemLibraryMethod {
  return {
    name: method.displayName ?? method.name,
    ...(method.returnType !== undefined ? { returnType: method.returnType.type } : {}),
    variables: [
      ...method.inputs.map((p) => ({ name: pinName(p), class: 'input' as const, type: typeRef(p.type) })),
      ...method.outputs.map((p) => ({ name: pinName(p), class: 'output' as const, type: typeRef(p.type) })),
      ...method.inouts.map((p) => ({ name: pinName(p), class: 'inOut' as const, type: typeRef(p.type) })),
    ],
  }
}

type LibraryBlockDTO = StlibArchiveDTO['manifest']['functionBlocks'][number]

/**
 * The methods a block offers a caller: its own PUBLIC ones and those it
 * inherits through EXTENDS from a block of the same library, an override
 * replacing its base's (IEC 61131-3 6.6.5.5).
 */
function publicMethodsOf(
  fb: LibraryBlockDTO,
  blocksByName: ReadonlyMap<string, LibraryBlockDTO>,
): { methods?: SystemLibraryMethod[] } {
  const byName = new Map<string, StlibMethodDTO>()
  const seen = new Set<string>()
  for (
    let block: LibraryBlockDTO | undefined = fb;
    block;
    block = blocksByName.get(block.extends?.toUpperCase() ?? '')
  ) {
    if (seen.has(block.name.toUpperCase())) break
    seen.add(block.name.toUpperCase())
    for (const method of block.methods ?? []) {
      if ((method.visibility ?? 'PUBLIC') !== 'PUBLIC') continue
      if (!byName.has(method.name.toUpperCase())) byName.set(method.name.toUpperCase(), method)
    }
  }
  return byName.size > 0 ? { methods: [...byName.values()].map(toMethod) } : {}
}

/**
 * @param options.executionControl - give every block EN / ENO in Ladder and
 *   FBD (`SystemLibraryPou.executionControl`); true for an installed library.
 */
export function stlibToSystemLibrary(
  archive: StlibArchiveDTO,
  options: { executionControl?: boolean } = {},
): SystemLibrary {
  const m = archive.manifest
  const pous: SystemLibraryPou[] = []
  const executionControl = options.executionControl === true ? { executionControl: true as const } : {}

  for (const fn of m.functions) {
    const variables: SystemLibraryVariable[] = [
      ...fn.parameters.map((p) => ({
        name: pinName(p),
        class: classFromDirection(p.direction),
        type: typeRef(p.type),
      })),
      // Functions return a single value; surface it as a synthetic OUT
      // pin so block-rendering treats functions and FBs uniformly.
      { name: 'OUT', class: 'output' as const, type: typeRef(fn.returnType) },
    ]
    pous.push({
      // As the library declared it: IEC names ignore case, and every lookup does too.
      name: fn.displayName ?? fn.name,
      type: 'function',
      language: 'st',
      variables,
      body: '',
      documentation: fn.documentation ?? '',
      extensible: fn.variadic !== undefined,
      category: fn.category,
      ...executionControl,
    })
  }

  // Native blocks carry their authored file in `archive.sources`, located via
  // the manifest entry's `sourceFile`.
  const sourceByFile = new Map((archive.sources ?? []).map((src) => [src.fileName, src.source]))

  const blocksByName = new Map(m.functionBlocks.map((block) => [block.name.toUpperCase(), block]))
  for (const fb of m.functionBlocks) {
    const variables: SystemLibraryVariable[] = [
      ...fb.inputs.map((v) => {
        // An input's declared default (STruC++ writes it into the manifest the
        // way it does for function parameters): the pin may be left unwired.
        const initialValue = (v as { initialValue?: string }).initialValue
        return {
          name: pinName(v),
          class: 'input' as const,
          type: typeRef(v.type),
          ...(initialValue !== undefined ? { initialValue } : {}),
          // `R_EDGE` / `F_EDGE`: the pin is drawn with the edge marker.
          ...(v.edge !== undefined ? { edge: v.edge } : {}),
        }
      }),
      ...fb.outputs.map((v) => ({
        name: pinName(v),
        class: 'output' as const,
        type: typeRef(v.type),
      })),
      ...fb.inouts.map((v) => ({
        name: pinName(v),
        class: 'inOut' as const,
        type: typeRef(v.type),
      })),
    ]
    // A native (C/C++, Python) block is surfaced under its own name, exactly
    // like every other library block. It briefly carried a `<library>__<name>`
    // prefix to keep two libraries' same-named blocks apart, but nothing else
    // in the system speaks that name: `resolveFunctionBlockPins` looks blocks
    // up by the manifest name, so a prefixed entry resolved to no pins and the
    // graphical editors could not build an instance for it. Name collisions
    // are settled the way they are everywhere else — the project's own POU
    // wins — rather than by giving native blocks a private namespace.
    const nativeLanguage = fb.implementation
    pous.push({
      name: fb.displayName ?? fb.name,
      type: 'function-block',
      language: nativeLanguage ?? 'st',
      variables,
      body: nativeLanguage ? (sourceByFile.get(fb.sourceFile ?? '') ?? '') : '',
      documentation: fb.documentation ?? '',
      category: fb.category,
      ...executionControl,
      ...(fb.extends !== undefined ? { extends: fb.extends } : {}),
      ...(fb.implements !== undefined && fb.implements.length > 0 ? { implements: [...fb.implements] } : {}),
      ...(fb.isAbstract === true ? { isAbstract: true as const } : {}),
      ...publicMethodsOf(fb, blocksByName),
    })
  }

  const interfaces: SystemLibraryInterface[] = (m.interfaces ?? []).map((iface) => ({
    name: iface.name,
    ...(iface.extends !== undefined && iface.extends.length > 0 ? { extends: [...iface.extends] } : {}),
    methods: iface.methods.map(toMethod),
    documentation: iface.documentation ?? '',
    ...(iface.category !== undefined ? { category: iface.category } : {}),
  }))

  const result: SystemLibrary = {
    name: m.name,
    author: '',
    version: m.version,
    stPath: '',
    cPath: '',
    pous,
  }
  if (m.displayName) result.displayName = m.displayName
  if (interfaces.length > 0) result.interfaces = interfaces
  const dataTypes = toDataTypes(m.types ?? [])
  if (dataTypes.length > 0) result.dataTypes = dataTypes
  const structs = libraryStructs(m.types ?? [])
  if (structs.length > 0) result.structs = structs
  const enums = libraryEnums(m.types ?? [])
  if (enums.length > 0) result.enums = enums
  return result
}

/**
 * `archives` as library-tree entries without the POUs no PLC build can use, even with every installed library: a POU
 * that needs the HMI core (a widget, say) is left out, and a library may be left with none. `requirements` are the
 * archives' `libraryPouRequirements`.
 *
 * @param bundledNames - the libraries that ship with the editor. Every other
 *   library's blocks get EN / ENO (`SystemLibraryPou.executionControl`); when
 *   omitted, none do.
 */
export function stlibsToSystemLibraries(
  archives: StlibArchiveDTO[],
  requirements: readonly LibraryPouRequirements[] = libraryPouRequirements(archives),
  bundledNames?: Iterable<string>,
): SystemLibrary[] {
  const bundled = bundledNames === undefined ? undefined : new Set(bundledNames)
  const unusable = plcUnusablePous(
    requirements,
    requirements.map((library) => library.name),
  )
  return archives.map((archive) => {
    const library = stlibToSystemLibrary(archive, {
      executionControl: bundled !== undefined && !bundled.has(archive.manifest.name),
    })
    const pous = library.pous.filter((pou) => !isUnusablePou(unusable, library.name, pou.name))
    return pous.length === library.pous.length ? library : { ...library, pous }
  })
}

/**
 * The system libraries a project uses (`libraryNames`, from `projectLibraryNames`) as its PLC library tree shows them:
 * without the POUs a PLC build of the project cannot use, such as a POU of a library the project does not list.
 */
/** The libraries among `system` named in `libraryNames` (the project's libraries), in `system` order. */
export function projectSystemLibraries(
  system: readonly SystemLibrary[],
  libraryNames: readonly string[],
): SystemLibrary[] {
  const names = new Set(libraryNames)
  return system.filter((library) => names.has(library.name))
}

export function projectPlcLibraries(
  system: readonly SystemLibrary[],
  requirements: readonly LibraryPouRequirements[],
  libraryNames: readonly string[],
): SystemLibrary[] {
  const unusable = plcUnusablePous(requirements, libraryNames)
  return projectSystemLibraries(system, libraryNames).map((library) => {
    const pous = library.pous.filter((pou) => !isUnusablePou(unusable, library.name, pou.name))
    return pous.length === library.pous.length ? library : { ...library, pous }
  })
}
