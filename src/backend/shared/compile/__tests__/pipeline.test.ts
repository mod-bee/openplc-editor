/**
 * Tests for the shared compile pipeline orchestrator.
 *
 * The pipeline composes a bunch of shared helpers + four async port
 * methods.  Each branch (simulator / runtime v4 / runtime v3 /
 * arduino-direct, with `compileOnly` variants for each) is exercised
 * here by mocking the port + the heavy shared dependencies
 * (`runProgramBuildPipeline`).
 * The actual content-authoring steps (defines, confs, composers) are
 * covered by their own unit tests; this suite focuses on the
 * orchestration — call ordering, branch dispatch, error propagation,
 * emit-event payloads.
 */

import { hmiSettingsSchema } from '../../../../middleware/shared/utils/hmi/settings'
import type { BundleFile } from '../../../../middleware/shared/utils/library/bundle-file'
import hals from '../../firmware/hals.json'
import type { DevicePin } from '../../types/PLC/devices'
import { buildArduinoCliCompileArgs } from '../../firmware/build-arduino-cli-args'
import type { PLCProjectData } from '../../types/PLC/open-plc'
import type {
  CompilerPlatformPort,
  PlatformDeviceContext,
} from '../../../../middleware/shared/ports/compiler-platform-port'

// Mocks for heavy shared deps.  Use `jest.fn()` so individual tests
// can override `.mockReturnValueOnce` / `.mockResolvedValueOnce`.
jest.mock('../../library/program-build-pipeline', () => ({
  runProgramBuildPipeline: jest.fn(),
}))
jest.mock('../../library/program-build-helpers', () => ({
  buildKnownPous: jest.fn(() => []),
  emitCompileErrorEvents: jest.fn(
    (
      errors: Array<{ formatted: string; raw: unknown }>,
      emit: (msg: string, level: 'error', err?: unknown) => void,
      header: string,
    ) => {
      emit(header, 'error')
      for (const err of errors) emit(err.formatted, 'error', err.raw)
    },
  ),
}))
jest.mock('../../firmware/build-arduino-cli-args', () => ({
  buildArduinoCliCompileArgs: jest.fn(() => ['compile', '-b', 'arduino:avr:mega']),
}))
jest.mock('../../firmware/runtime-version-gate', () => ({
  isStrucppCompatibleRuntime: jest.fn(() => true),
  describeIncompatibleRuntime: jest.fn(
    (v: string | null) => `Runtime ${String(v)} is too old; please upgrade to 4.1.0+.`,
  ),
  // The two DOPE-448 message builders. Only the message text is stubbed —
  // the *decisions* are made by `isVersionAtLeast` from
  // `frontend/utils/semver`, which is deliberately NOT mocked so these tests
  // exercise the real comparison.
  describeEditorTooOldForRuntime: jest.fn(
    (a: { minEditorVersion: string }) => `This editor is older than the runtime requires (${a.minEditorVersion}).`,
  ),
  describeVppRuntimeMismatch: jest.fn(
    (a: { boardTarget: string; minRuntimeVersion: string }) =>
      `Board "${a.boardTarget}" needs runtime ${a.minRuntimeVersion} or newer.`,
  ),
}))
// Mock the conf-generator step so tests can deterministically force
// the runtime-v4 confs branch to throw (covers the pipeline's outer
// try/catch that wraps the EtherCAT / OPC-UA validators).  Default
// return value gives all branches a passing shape; individual tests
// override via `.mockImplementationOnce`.
jest.mock('../steps/generate-confs', () => ({
  generateRuntimeConfs: jest.fn(() => ({
    modbusSlave: '',
    modbusMaster: '',
    s7Comm: '',
    opcUa: null,
    ethercat: '',
    ethercatBusconfig: null,
    ethercatIomapping: null,
  })),
}))

jest.mock('../../hmi/artefact/compose-hmi-artefact', () => ({
  ...jest.requireActual('../../hmi/artefact/compose-hmi-artefact'),
  composeHmiArtefact: jest.fn(),
}))

jest.mock('../../hmi/firmware/compose-hmi-firmware', () => ({
  ...jest.requireActual('../../hmi/firmware/compose-hmi-firmware'),
  composeHmiFirmware: jest.fn(),
}))

import { composeHmiArtefact } from '../../hmi/artefact/compose-hmi-artefact'
import { composeHmiFirmware } from '../../hmi/firmware/compose-hmi-firmware'
import { runProgramBuildPipeline } from '../../library/program-build-pipeline'
import { isStrucppCompatibleRuntime } from '../../firmware/runtime-version-gate'
import { generateRuntimeConfs } from '../steps/generate-confs'

import { runCompilePipeline, type RunCompilePipelineArgs, type PipelineProgressEvent } from '../pipeline'

const mockedComposeHmi = composeHmiArtefact as jest.MockedFunction<typeof composeHmiArtefact>
const mockedComposeHmiFirmware = composeHmiFirmware as jest.MockedFunction<typeof composeHmiFirmware>
const mockedConfs = generateRuntimeConfs as jest.MockedFunction<typeof generateRuntimeConfs>
const mockedStrucpp = runProgramBuildPipeline as jest.MockedFunction<typeof runProgramBuildPipeline>
const mockedVersionGate = isStrucppCompatibleRuntime as jest.MockedFunction<typeof isStrucppCompatibleRuntime>

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makePort(overrides: Partial<CompilerPlatformPort> = {}): jest.Mocked<CompilerPlatformPort> {
  return {
    computeMd5: jest.fn().mockResolvedValue('a'.repeat(32)),
    transpileToSt: jest.fn().mockResolvedValue({ ok: true, programSt: 'PROGRAM main\nEND_PROGRAM' }),
    compileArduino: jest.fn().mockResolvedValue({ ok: true, binary: new Uint8Array([1, 2, 3]) }),
    compileToWasm: jest.fn().mockResolvedValue({
      ok: true,
      wasm: new Uint8Array([0, 97, 115, 109]),
      stats: { units: 3, cached: 1 },
      diagnostics: [],
    }),
    uploadRuntimeV4: jest.fn().mockResolvedValue({ ok: true }),
    uploadArduinoBoard: jest.fn().mockResolvedValue({ ok: true }),
    uploadRuntimeV3: jest.fn().mockResolvedValue({ ok: true }),
    checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: '4.1.0' }),
    packageVppPlugin: jest.fn().mockResolvedValue({ files: {} }),
    materializeRuntimeV4Bundle: jest.fn().mockResolvedValue({ written: 0 }),
    compileWasmModule: jest.fn().mockResolvedValue({
      ok: true,
      wasm: new Uint8Array([0, 97, 115, 109]),
      stats: { units: 1, cached: 0 },
      diagnostics: [],
    }),
    readHmiSources: jest.fn().mockResolvedValue({}),
    ...overrides,
  } as jest.Mocked<CompilerPlatformPort>
}

const projectDataFixture = {
  pous: [],
  dataTypes: [],
  configuration: { resource: { tasks: [], instances: [], globalVariables: [] } },
  servers: [],
  remoteDevices: [],
} as unknown as PLCProjectData

const deviceContextFixture: PlatformDeviceContext = {
  kind: 'editor-https',
  ip: '192.168.1.10',
  jwt: 'jwt-token',
}

const simulatorSupportFiles: Record<string, string> = {
  'wasm-sim/sim_main.cpp': '// shim',
  'wasm-sim/sim_python.cpp': '// python blocks',
  'wasm-sim/core/api/Common.cpp': '// common',
  'wasm-sim/core/api/Print.cpp': '// print',
  'wasm-sim/core/api/Stream.cpp': '// stream',
  'wasm-sim/core/api/String.cpp': '// string',
}

/** The files of the simulator compile request the pipeline handed to the port. */
const simulatorRequestFiles = (port: jest.Mocked<CompilerPlatformPort>): Record<string, string | Uint8Array> =>
  jest.mocked(port.compileToWasm).mock.calls[0][0].files

function makeArgs(overrides: Partial<RunCompilePipelineArgs> = {}): RunCompilePipelineArgs {
  return {
    projectData: projectDataFixture,
    boardTarget: 'OpenPLC Simulator',
    boardRuntime: 'simulator',
    boardEntry: { platform: 'arduino:avr:mega', core: 'arduino:avr', define: ['__AVR_ATmega2560__'] },
    devicePinMapping: [] as DevicePin[],
    isSimulator: true,
    isRuntimeV4: false,
    isRuntimeV3: false,
    compileOnly: false,
    libraryArchives: [],
    missingLibraries: [],
    firmwareSkeleton: {
      'examples/Baremetal/Baremetal.ino': '// sketch',
      'src/arduino.cpp': '// hal',
      ...simulatorSupportFiles,
    },
    strucppRuntimeHeaders: {},
    avrLibStdCppInclude: '/usr/avr/include',
    arduinoCliParallel: false,
    hmi: null,
    ...overrides,
  }
}

function captureEvents() {
  const events: PipelineProgressEvent[] = []
  return { events, emit: (e: PipelineProgressEvent) => events.push(e) }
}

beforeEach(() => {
  jest.clearAllMocks()
  // Default-mock: strucpp succeeds with empty file map.
  mockedStrucpp.mockReturnValue({
    success: true,
    files: [{ name: 'debug-map.json', content: '{}' }],
    errors: [],
    warnings: [],
    md5Hash: 'a'.repeat(32),
    splitterFallbackMessage: null,
    debugMapSummary: null,
    retainBlobSize: null,
  })
  // Default-mock: version gate returns compatible.
  mockedVersionGate.mockReturnValue(true)
})

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

describe('runCompilePipeline — simulator path', () => {
  it('runs preprocess → ST → strucpp → simulator compile and returns the WebAssembly module', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()

    const result = await runCompilePipeline(makeArgs(), port, emit)

    expect(result.success).toBe(true)
    expect(result.binary).toEqual(new Uint8Array([0, 97, 115, 109]))
    expect(result.uploaded).toBe(false)
    expect(port.transpileToSt).toHaveBeenCalledTimes(1)
    // The pipeline hands the in-process transpiler the project IR plus
    // a log callback — no XML / transpiler flags flow through anymore.
    expect(port.transpileToSt).toHaveBeenCalledWith(
      expect.objectContaining({ projectData: expect.anything() }),
      expect.any(Function),
    )
    expect(port.compileToWasm).toHaveBeenCalledTimes(1)
    expect(port.compileArduino).not.toHaveBeenCalled()
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(port.uploadArduinoBoard).not.toHaveBeenCalled()
    expect(events.map((e) => e.stage)).toContain('done')
    expect(events.some((e) => e.stage === 'simulator-compile' && e.message.includes('3 files (1 reused)'))).toBe(true)
  })

  it('compiles the assembled firmware files as one simulator request, the sketch as a C++ unit', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        firmwareSkeleton: { 'examples/Baremetal/Baremetal.ino': 'void setup() {}\n', ...simulatorSupportFiles },
      }),
      port,
      emit,
    )
    const [request] = jest.mocked(port.compileToWasm).mock.calls[0]
    expect(request.files['examples/Baremetal/Baremetal.ino']).toBeUndefined()
    expect(request.files['examples/Baremetal/Baremetal.cpp']).toContain('void setup() {}')
    expect(request.files['src/program_md5.h']).toContain('#define PROGRAM_MD5 "')
    expect(request.files['src/defines.h']).not.toContain('PROGRAM_MD5')
    expect(request.units.map((unit) => unit.source)).toContain('examples/Baremetal/Baremetal.cpp')
    expect(request.output).toBe('simulator.wasm')
  })

  it('forwards a positive retainBlobSize into defines.h', async () => {
    // The pipeline branch that carries the size was only ever exercised with
    // `null`. `generate-defines` was covered directly, so the define itself was
    // tested — but nothing proved the pipeline actually hands the number over,
    // and a program that retains something needs it or the firmware's
    // static_assert has nothing to check against.
    mockedStrucpp.mockReturnValue({
      success: true,
      files: [{ name: 'debug-map.json', content: '{}' }],
      errors: [],
      warnings: [],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: 'Debug map: 3 leaves in 1 arrays; retain blob 148 bytes',
      retainBlobSize: 148,
    })

    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(makeArgs({}), port, emit)

    expect(simulatorRequestFiles(port)['src/defines.h']).toContain('#define OPLC_RETAIN_BLOB_SIZE 148')
  })

  it('omits the define when nothing is retained', async () => {
    // Boards that never touch retain must see byte-identical defines.h, or
    // every one of them rebuilds for no reason.
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(makeArgs({}), port, emit)
    expect(simulatorRequestFiles(port)['src/defines.h']).not.toContain('OPLC_RETAIN_BLOB_SIZE')
  })

  it('materialises resources from enabled libraries into the firmware bundle', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        projectData: {
          ...projectDataFixture,
          libraries: [{ name: 'demo_lib', version: '0.1.0' }],
        } as unknown as PLCProjectData,
        libraryArchives: [
          {
            manifest: { name: 'demo_lib' },
            // Two library folders in one archive's resources/ tree.
            resources: [
              { path: 'DemoProtocol/library.properties', content: 'name=DemoProtocol\n' },
              { path: 'DemoProtocol/src/DemoApi.h', content: '#pragma once\n' },
              { path: 'DemoProtocol/src/transport/Serial.cpp', content: '// serial\n' },
              { path: 'DemoSupport/src/DemoSupport.h', content: '// support\n' },
            ],
          },
          // Resolved alongside the enabled set but not enabled by the
          // project — its resources must not reach the build.
          {
            manifest: { name: 'oscat-basic' },
            resources: [{ path: 'Oscat/src/Oscat.h', content: '// oscat\n' }],
          },
        ],
      }),
      port,
      emit,
    )
    const [callArgs] = port.compileArduino.mock.calls[0]
    // Each folder in resources/ becomes its own library, layout preserved.
    expect(callArgs.files['libraries/DemoProtocol/library.properties']).toBe('name=DemoProtocol\n')
    expect(callArgs.files['libraries/DemoProtocol/src/DemoApi.h']).toBe('#pragma once\n')
    expect(callArgs.files['libraries/DemoProtocol/src/transport/Serial.cpp']).toBe('// serial\n')
    expect(callArgs.files['libraries/DemoSupport/src/DemoSupport.h']).toBe('// support\n')

    // Not enabled by the project, so neither its files nor its --library
    // reach the build.
    expect(callArgs.files['libraries/Oscat/src/Oscat.h']).toBeUndefined()

    // arduino-cli only recurses into a library that has a library.properties,
    // so each folder has to be named on the command line as its own library.
    const [, argOptions] = jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)!
    expect(argOptions.resourceLibraryPaths).toEqual(['libraries/DemoProtocol', 'libraries/DemoSupport'])
  })

  it("materialises a library project's own resources when it verifies itself", async () => {
    // A library project does not list itself in `libraries`, so without this
    // its blocks resolve their includes against whatever is installed on the
    // machine — or fail.
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        projectData: {
          ...projectDataFixture,
          ownLibraryResources: [
            { path: 'DemoProtocol/library.properties', content: 'name=DemoProtocol\n' },
            { path: 'DemoProtocol/src/DemoApi.h', content: '#pragma once\n' },
          ],
        } as unknown as PLCProjectData,
        libraryArchives: [],
      }),
      port,
      emit,
    )
    const [callArgs] = port.compileArduino.mock.calls[0]
    expect(callArgs.files['libraries/DemoProtocol/src/DemoApi.h']).toBe('#pragma once\n')

    const [, argOptions] = jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)!
    expect(argOptions.resourceLibraryPaths).toEqual(['libraries/DemoProtocol'])
  })

  it('skips a resource whose path would escape the build directory', async () => {
    // Archive paths become files under the compilation path, and an installed
    // `.stlib` is untrusted by the time a consuming project unpacks it.
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        projectData: {
          ...projectDataFixture,
          libraries: [{ name: 'demo_lib', version: '0.1.0' }],
        } as unknown as PLCProjectData,
        libraryArchives: [
          {
            manifest: { name: 'demo_lib' },
            resources: [
              { path: '../../escaped.h', content: '// escaped\n' },
              { path: '/etc/passwd', content: '// absolute\n' },
              { path: 'DemoProtocol/../../escaped.h', content: '// traversal\n' },
              { path: 'DemoProtocol/src/DemoApi.h', content: '// fine\n' },
            ],
          },
        ],
      }),
      port,
      emit,
    )
    const [callArgs] = port.compileArduino.mock.calls[0]
    const keys = Object.keys(callArgs.files)
    expect(keys.some((k) => k.includes('..'))).toBe(false)
    expect(keys.some((k) => k.includes('passwd'))).toBe(false)
    expect(callArgs.files['libraries/DemoProtocol/src/DemoApi.h']).toBe('// fine\n')
  })

  it("compiles an enabled library's C/C++ resources into the simulator module, each src/ on the include path", async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        projectData: {
          ...projectDataFixture,
          libraries: [{ name: 'demo_lib', version: '0.1.0' }],
        } as unknown as PLCProjectData,
        libraryArchives: [
          {
            manifest: { name: 'demo_lib' },
            resources: [
              { path: 'DemoProtocol/library.properties', content: 'name=DemoProtocol\n' },
              { path: 'DemoProtocol/src/DemoApi.h', content: '#pragma once\n' },
              { path: 'DemoProtocol/src/transport/Serial.cpp', content: '// serial\n' },
              { path: 'DemoProtocol/src/crc.c', content: '// crc\n' },
              { path: 'DemoSupport/src/DemoSupport.h', content: '// support\n' },
            ],
          },
        ],
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(port.compileArduino).not.toHaveBeenCalled()
    const [request] = jest.mocked(port.compileToWasm).mock.calls[0]
    expect(request.files['libraries/DemoProtocol/src/DemoApi.h']).toBe('#pragma once\n')
    expect(request.files['libraries/DemoProtocol/src/transport/Serial.cpp']).toBe('// serial\n')
    expect(request.units).toEqual(
      expect.arrayContaining([
        { source: 'libraries/DemoProtocol/src/transport/Serial.cpp', language: 'c++' },
        { source: 'libraries/DemoProtocol/src/crc.c', language: 'c' },
      ]),
    )
    for (const flags of [request.cxxFlags, request.cFlags]) {
      expect(flags).toEqual(expect.arrayContaining(['-Ilibraries/DemoProtocol/src', '-Ilibraries/DemoSupport/src']))
    }
  })

  it('refuses, naming the library, a simulator build whose library resource is precompiled code', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        projectData: {
          ...projectDataFixture,
          libraries: [{ name: 'vendor_lib', version: '1.0.0' }],
        } as unknown as PLCProjectData,
        libraryArchives: [
          {
            manifest: { name: 'vendor_lib' },
            resources: [
              { path: 'VendorDrv/library.properties', content: 'name=VendorDrv\r\nprecompiled=true\r\n' },
              { path: 'VendorDrv/src/VendorDrv.h', content: '#pragma once\n' },
              { path: 'VendorDrv/src/glue.cpp', content: '// glue\n' },
              { path: 'VendorDrv/src/esp32/libVendorDrv.a', content: 'ITxhcmNoPgo=', encoding: 'base64' },
            ],
          },
        ],
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(port.compileToWasm).not.toHaveBeenCalled()
    expect(mockedStrucpp).not.toHaveBeenCalled()
    const error = events.find((event) => event.level === 'error')
    expect(error?.message).toContain('library "vendor_lib"')
    expect(error?.message).toContain('src/esp32/libVendorDrv.a')
  })

  it('compiles the sources of a precompiled=full resource in the simulator and leaves its .a out', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        projectData: {
          ...projectDataFixture,
          libraries: [{ name: 'vendor_lib', version: '1.0.0' }],
        } as unknown as PLCProjectData,
        libraryArchives: [
          {
            manifest: { name: 'vendor_lib' },
            resources: [
              { path: 'VendorDrv/library.properties', content: 'name=VendorDrv\nprecompiled=full\n' },
              { path: 'VendorDrv/src/VendorDrv.cpp', content: '// source\n' },
              { path: 'VendorDrv/src/esp32/libVendorDrv.a', content: 'ITxhcmNoPgo=', encoding: 'base64' },
            ],
          },
        ],
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    const [request] = jest.mocked(port.compileToWasm).mock.calls[0]
    expect(request.files['libraries/VendorDrv/src/esp32/libVendorDrv.a']).toBeUndefined()
    expect(request.units).toContainEqual({ source: 'libraries/VendorDrv/src/VendorDrv.cpp', language: 'c++' })
  })

  it('hands a resource .a to an arduino-cli build as bytes, not as its base64 text', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        projectData: {
          ...projectDataFixture,
          libraries: [{ name: 'vendor_lib', version: '1.0.0' }],
        } as unknown as PLCProjectData,
        libraryArchives: [
          {
            manifest: { name: 'vendor_lib' },
            resources: [
              { path: 'VendorDrv/library.properties', content: 'name=VendorDrv\nprecompiled=true\n' },
              { path: 'VendorDrv/src/esp32/libVendorDrv.a', content: 'ITxhcmNoPgo=', encoding: 'base64' },
            ],
          },
        ],
      }),
      port,
      emit,
    )
    const [callArgs] = port.compileArduino.mock.calls[0]
    expect(callArgs.files['libraries/VendorDrv/src/esp32/libVendorDrv.a']).toEqual({ base64: 'ITxhcmNoPgo=' })
  })

  it('compileOnly returns success without invoking uploadArduinoBoard', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs({ isSimulator: false, compileOnly: true }), port, emit)
    expect(result.success).toBe(true)
    expect(port.uploadArduinoBoard).not.toHaveBeenCalled()
  })
})

describe('runCompilePipeline — blank FBD variable guard', () => {
  const fbdPouWithEmptyVar = {
    type: 'program',
    data: {
      name: 'main',
      language: 'fbd',
      variables: [],
      documentation: '',
      body: {
        language: 'fbd',
        value: {
          name: 'main',
          rung: {
            comment: '',
            nodes: [
              {
                id: 'blk',
                type: 'block',
                position: { x: 0, y: 0 },
                draggable: true,
                selectable: true,
                data: { variant: { name: 'blink_py' }, variable: { name: 'BLINK_PY0' } },
              },
              {
                id: 'n1',
                type: 'output-variable',
                position: { x: 16, y: 32 },
                draggable: true,
                selectable: true,
                data: { variable: { name: '' } },
              },
            ],
            edges: [{ id: 'e1', source: 'blk', sourceHandle: 'blink_out', target: 'n1', targetHandle: 'in' }],
          },
        },
      },
    },
  }

  it('bails at the validate stage before the ST transpile when an FBD variable is unnamed', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()

    const projectData = {
      ...projectDataFixture,
      pous: [fbdPouWithEmptyVar],
    } as unknown as PLCProjectData

    const result = await runCompilePipeline(makeArgs({ projectData }), port, emit)

    expect(result.success).toBe(false)
    // Validation runs before transpilation.
    expect(port.transpileToSt).not.toHaveBeenCalled()
    // The user-facing error names the POU and the kind of block.
    const validateError = events.find((e) => e.stage === 'validate' && e.level === 'error')
    expect(validateError?.message).toContain('POU "main"')
    expect(validateError?.message).toContain('output variable block has no name')
    // Identifies what the block is wired to rather than raw coordinates.
    expect(validateError?.message).toContain('connected to "blink_out" of "BLINK_PY0"')
    expect(events.some((e) => e.message === 'Stopping compilation process.')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Step 0a: the I/O image gate
// ---------------------------------------------------------------------------

describe('runCompilePipeline — I/O image gate', () => {
  const pouLocating = (location: string) => ({
    type: 'program',
    data: {
      name: 'main',
      language: 'st',
      documentation: '',
      body: { language: 'st', value: '' },
      variables: [{ name: 'valve', location }],
    },
  })

  const withPou = (location: string) =>
    ({ ...projectDataFixture, pous: [pouLocating(location)] }) as unknown as PLCProjectData

  /** Same, plus a Modbus server stating the memory area the declaration sits
   *  in. Memory needs a producer like every other area, so a case that is
   *  about something else entirely has to say where the area comes from. */
  const withBackedPou = (location: string, bufferMapping: Record<string, Record<string, number>>) =>
    ({
      ...projectDataFixture,
      pous: [pouLocating(location)],
      servers: [
        {
          name: 'mb',
          protocol: 'modbus-tcp',
          modbusSlaveConfig: { enabled: true, transports: ['tcp'], bufferMapping },
        },
      ],
    }) as unknown as PLCProjectData

  /** A real arduino-cli target. The default fixture is the SIMULATOR, which is
   *  exempt from the gate, so a case about the gate has to say so. */
  const arduinoArgs = (overrides: Partial<RunCompilePipelineArgs> = {}) =>
    makeArgs({
      isSimulator: false,
      boardRuntime: 'arduino-cli',
      boardTarget: 'Arduino Mega 2560',
      boardEntry: {
        platform: 'arduino:avr:mega',
        core: 'arduino:avr',
        define: ['__AVR_ATmega2560__'],
        compiler: 'arduino-cli',
      } as RunCompilePipelineArgs['boardEntry'],
      compileOnly: true,
      ...overrides,
    })

  it('WARNS about two writers on one output and still compiles', async () => {
    // IEC 61131-3 does not forbid declaring one located variable in two POUs,
    // so the editor does not either -- which write survives is the
    // programmer's business. What the compile owes them is the fact that the
    // addresses are global and POU order decides the winner, which neither
    // declaration shows on its own. So: a warning, and the build carries on.
    const port = makePort()
    const { events, emit } = captureEvents()

    const twoWriters = {
      ...projectDataFixture,
      pous: [
        pouLocating('%QW3'),
        {
          type: 'program',
          data: {
            name: 'second',
            language: 'st',
            documentation: '',
            body: { language: 'st', value: '' },
            variables: [{ name: 'pump', location: '%QW3' }],
          },
        },
      ],
    } as unknown as PLCProjectData

    const result = await runCompilePipeline(
      arduinoArgs({
        projectData: twoWriters,
        devicePinMapping: [{ pin: '3', pinType: 'analogOutput', address: '%QW3' }] as DevicePin[],
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
    const warned = events.filter((e) => e.message.includes('drive the same output'))
    expect(warned).toHaveLength(1)
    expect(warned[0].level).toBe('warning')
    // Both names, because either one may be the mistake.
    expect(warned[0].message).toContain('valve')
    expect(warned[0].message).toContain('pump')
    // And it never says the compiler refuses it, because it does not.
    expect(warned[0].message).not.toContain('refuse')
  })

  it('bails before transpilation when an output declaration has no producer', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()

    const result = await runCompilePipeline(arduinoArgs({ projectData: withPou('%QW3859') }), port, emit)

    expect(result.success).toBe(false)
    // The gate sits before Step 1, so nothing downstream ran.
    expect(port.transpileToSt).not.toHaveBeenCalled()
    const validateError = events.find((e) => e.stage === 'validate' && e.level === 'error')
    expect(validateError?.message).toContain('valve at %QW3859')
    expect(events.some((e) => e.message === 'Stopping compilation process.')).toBe(true)
  })

  it('names the board when the area does not exist on this target', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()

    // Bare metal declares no bool_memory, so %MX is not an address there.
    const result = await runCompilePipeline(arduinoArgs({ projectData: withPou('%MX0.1') }), port, emit)

    expect(result.success).toBe(false)
    const validateError = events.find((e) => e.stage === 'validate' && e.level === 'error')
    expect(validateError?.message).toContain('"Arduino Mega 2560" has no %MX area at all')
  })

  it('accepts %MX on the runtime-v4 branch, which does have bool_memory', async () => {
    const port = makePort()
    const { emit } = captureEvents()

    const result = await runCompilePipeline(
      makeArgs({
        projectData: withBackedPou('%MX0.1', { coils: { mxBits: 8 } }),
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'OpenPLC Runtime v4 (RPi)',
        // Server exposure is capability-scoped, and the capabilities come from
        // `boardEntry`, not from `boardRuntime`. Without it the target runs no
        // Modbus server, the exposure is ignored and the declaration is unbacked.
        boardEntry: { compiler: 'openplc-compiler' } as RunCompilePipelineArgs['boardEntry'],
        compileOnly: true,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
  })

  it('accepts a declaration a pin produces', async () => {
    const port = makePort()
    const { emit } = captureEvents()

    const result = await runCompilePipeline(
      arduinoArgs({
        projectData: withPou('%QW0'),
        devicePinMapping: [{ pin: '3', pinType: 'analogOutput', address: '%QW0' }] as DevicePin[],
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
  })

  it('ships the sizes to the device as image.conf', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()

    await runCompilePipeline(
      makeArgs({
        projectData: withBackedPou('%MW7', { holdingRegisters: { mwCount: 8 } }),
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'OpenPLC Runtime v4 (RPi)',
        // Server exposure is capability-scoped, and the capabilities come from
        // `boardEntry`, not from `boardRuntime`. Without it the target runs no
        // Modbus server, the exposure is ignored and the declaration is unbacked.
        boardEntry: { compiler: 'openplc-compiler' } as RunCompilePipelineArgs['boardEntry'],
        compileOnly: true,
      }),
      port,
      emit,
    )

    const materialize = port.materializeRuntimeV4Bundle
    if (!materialize) throw new Error('the test port must provide materializeRuntimeV4Bundle')
    const bundle = jest.mocked(materialize).mock.calls[0][0].bundle
    // %MW7 is one word past index 7, so the table needs eight.
    expect(bundle['image.conf']).toContain('int_memory=8')
    // Unconditional, so every area appears — zero included.
    expect(bundle['image.conf']).toContain('bool_output=0')
    expect(events.some((e) => e.message.includes('Generated image.conf'))).toBe(true)
  })

  it('refuses a Runtime v4 build with two enabled Modbus servers, naming them', async () => {
    // v4 does not compile the macros, but `generateModbusSlaveConfig` writes
    // ONE conf/modbus_slave.json and the sizer sizes for that one. A second
    // enabled server is dropped as silently there as it would be in firmware.
    const port = makePort()
    const { events, emit } = captureEvents()

    const twoServers = {
      ...projectDataFixture,
      pous: [pouLocating('%QW0')],
      servers: [
        {
          name: 'mb_a',
          protocol: 'modbus-tcp',
          modbusSlaveConfig: {
            enabled: true,
            transports: ['tcp'],
            bufferMapping: { holdingRegisters: { qwCount: 4 } },
          },
        },
        {
          name: 'mb_b',
          protocol: 'modbus-tcp',
          modbusSlaveConfig: {
            enabled: true,
            transports: ['tcp'],
            bufferMapping: { holdingRegisters: { qwCount: 8 } },
          },
        },
      ],
    } as unknown as PLCProjectData

    const result = await runCompilePipeline(
      makeArgs({
        projectData: twoServers,
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'OpenPLC Runtime v4 (RPi)',
        boardEntry: { compiler: 'openplc-compiler', platform: 'openplc:runtime:v4' },
        compileOnly: true,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(false)
    const error = events.find((e) => e.stage === 'validate' && e.level === 'error')
    expect(error?.message).toContain('mb_a')
    expect(error?.message).toContain('mb_b')
    expect(port.transpileToSt).not.toHaveBeenCalled()
  })

  it('lets the simulator carry two enabled Modbus servers', async () => {
    // The simulator serves none, so a project passing through it is not asked
    // to turn one off.
    const port = makePort()
    const { emit } = captureEvents()

    const twoServers = {
      ...projectDataFixture,
      pous: [pouLocating('%QW0')],
      servers: [
        {
          name: 'mb_a',
          protocol: 'modbus-tcp',
          modbusSlaveConfig: {
            enabled: true,
            transports: ['tcp'],
            bufferMapping: { holdingRegisters: { qwCount: 4 } },
          },
        },
        {
          name: 'mb_b',
          protocol: 'modbus-tcp',
          modbusSlaveConfig: {
            enabled: true,
            transports: ['tcp'],
            bufferMapping: { holdingRegisters: { qwCount: 8 } },
          },
        },
      ],
    } as unknown as PLCProjectData

    const result = await runCompilePipeline(makeArgs({ projectData: twoServers, compileOnly: true }), port, emit)

    expect(result.success).toBe(true)
  })

  it('builds the simulator with enabled OPC-UA and S7 servers, which it ignores', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const withServers = {
      ...projectDataFixture,
      servers: [
        {
          name: 'OPCUA',
          protocol: 'opcua',
          opcuaServerConfig: {
            server: { enabled: true, name: 'OpenPLC OPC UA Server', port: 4840, endpointPath: '/openplc/opcua' },
            securityProfiles: [],
            users: [],
            addressSpace: { namespaceUri: 'urn:openplc:opcua:namespace', nodes: [] },
          },
        },
        {
          name: 'S7',
          protocol: 's7comm',
          s7commSlaveConfig: { server: { enabled: true, port: 102 }, dataBlocks: [] },
        },
      ],
    } as unknown as PLCProjectData

    const result = await runCompilePipeline(
      makeArgs({
        projectData: withServers,
        boardEntry: { ...makeArgs().boardEntry, compiler: hals['OpenPLC Simulator'].compiler },
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
    const files = simulatorRequestFiles(port)
    expect(String(files['src/opcua_config.h'] ?? '')).not.toContain('OPCUA_ENABLED 1')
    expect(String(files['src/s7comm_config.h'] ?? '')).not.toContain('S7COMM_ENABLED 1')
  })

  it('composes a byte-identical bundle when the same project is compiled twice', async () => {
    // AC01 asks for the BUNDLE, not for each step. Every emitter being
    // deterministic on its own does not add up to a reproducible build: one
    // timestamp, or one map iterated in insertion order, is enough to break it,
    // and nothing else here compares two whole runs.
    const compose = async () => {
      const port = makePort()
      const { emit } = captureEvents()
      await runCompilePipeline(
        makeArgs({
          projectData: withBackedPou('%MW7', { holdingRegisters: { mwCount: 8 } }),
          isSimulator: false,
          isRuntimeV4: true,
          boardRuntime: 'openplc-compiler',
          boardTarget: 'OpenPLC Runtime v4 (RPi)',
          // `platform` is required by the type and unused on the v4 path; the
          // field that matters is `compiler`, which scopes server exposure.
          boardEntry: { compiler: 'openplc-compiler', platform: 'openplc:runtime:v4' },
          compileOnly: true,
        }),
        port,
        emit,
      )
      const materialize = port.materializeRuntimeV4Bundle
      if (!materialize) throw new Error('the test port must provide materializeRuntimeV4Bundle')
      return jest.mocked(materialize).mock.calls[0][0].bundle
    }

    const first = await compose()
    const second = await compose()

    // Stringified rather than compared with toEqual: key order is part of the
    // bytes, and a reordered bundle is a different file set to anything that
    // hashes or diffs it.
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('emits the sizes into defines.h on the arduino-cli path', async () => {
    const port = makePort()
    const { emit } = captureEvents()

    await runCompilePipeline(
      arduinoArgs({
        projectData: withPou('%QW3'),
        devicePinMapping: [
          { pin: '3', pinType: 'analogOutput', address: '%QW3' },
          { pin: '2', pinType: 'digitalInput', address: '%IX0.0' },
        ] as DevicePin[],
      }),
      port,
      emit,
    )

    const files = jest.mocked(port.compileArduino).mock.calls[0][0].files as Record<string, string>
    const defines = Object.entries(files).find(([name]) => name.endsWith('defines.h'))?.[1] ?? ''
    expect(defines).toContain('//Process image')
    // %QW3 is one word past index 3, and one %IX bit rounds to a whole byte.
    expect(defines).toContain('#define MAX_ANALOG_OUTPUT 4')
    expect(defines).toContain('#define MAX_DIGITAL_INPUT 8')
    // Areas the project does not touch are handed zero, not the fallback.
    expect(defines).toContain('#define MAX_MEMORY_WORD 0')
  })

  it('says in the build log where each sized area came from', async () => {
    // The size on its own is untraceable: three contributors can size an area
    // and the image takes the largest, so %QW = 4 might be the program's
    // producers or a Modbus config nobody has opened in a year. Naming the
    // source is what stops the user guessing which one to change.
    const port = makePort()
    const { events, emit } = captureEvents()

    await runCompilePipeline(
      arduinoArgs({
        projectData: withPou('%QW3'),
        devicePinMapping: [
          { pin: '3', pinType: 'analogOutput', address: '%QW3' },
          { pin: '2', pinType: 'digitalInput', address: '%IX0.0' },
        ] as DevicePin[],
      }),
      port,
      emit,
    )

    const lines = events.filter((e) => e.message.includes('sized to')).map((e) => e.message)
    expect(lines).toEqual(['%IX sized to 1 bit from address producers', '%QW sized to 4 words from address producers'])
  })

  it('says nothing about sizes for a target that keeps its firmware defaults', async () => {
    // v3 and the simulator are not sized, so a line here would describe an
    // image neither of them receives.
    //
    // %MW7 and not an output address: memory is its own producer, so it sizes
    // an area with no pins and no server in the project. An output would size
    // nothing here whatever the gate did, and the test would pass without
    // exercising it — which is exactly what it did before this comment.
    const port = makePort()
    const { events, emit } = captureEvents()

    await runCompilePipeline(
      makeArgs({
        projectData: withPou('%MW7'),
        isSimulator: false,
        isRuntimeV3: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'OpenPLC Runtime v3',
        compileOnly: true,
      }),
      port,
      emit,
    )

    expect(events.filter((e) => e.message.includes('sized to'))).toEqual([])
  })

  it('leaves the simulator defines.h without a process image block', async () => {
    // It keeps openplc.h's own fallbacks, so its defines.h is byte-identical
    // to what it was before any of this existed.
    const port = makePort()
    const { emit } = captureEvents()

    await runCompilePipeline(makeArgs(), port, emit)

    expect(simulatorRequestFiles(port)['src/defines.h']).not.toContain('Process image')
  })

  it('exempts the simulator, which has no producers by construction', async () => {
    // Its capability block hides the pin table and nothing seeds pins, so
    // PINMASK_DIN is empty and simulator.cpp's I/O loops run zero times.
    // Gating it would refuse a project for a producer the user cannot create.
    const port = makePort()
    const { emit } = captureEvents()

    const result = await runCompilePipeline(makeArgs({ projectData: withPou('%QW3859') }), port, emit)

    expect(result.success).toBe(true)
  })

  it('exempts runtime v3, whose image we neither size nor know', async () => {
    const port = makePort()
    const { emit } = captureEvents()

    const result = await runCompilePipeline(
      makeArgs({
        projectData: withPou('%QW3859'),
        isSimulator: false,
        isRuntimeV3: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'OpenPLC Runtime v3',
        compileOnly: true,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
  })

  it('reports both kinds of mistake in one run', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()

    const projectData = {
      ...projectDataFixture,
      pous: [
        {
          type: 'program',
          data: {
            name: 'main',
            language: 'st',
            documentation: '',
            body: { language: 'st', value: '' },
            variables: [
              { name: 'flag', location: '%MX0.1' },
              { name: 'valve', location: '%QW7' },
            ],
          },
        },
      ],
    } as unknown as PLCProjectData

    await runCompilePipeline(arduinoArgs({ projectData }), port, emit)

    // One fix per compile attempt would turn this into two round trips. The
    // unbacked report is one line per area plus one remedy line, and the
    // trailing entry is `bailError`'s own summary line.
    const errors = events.filter((e) => e.stage === 'validate' && e.level === 'error')
    expect(errors).toHaveLength(4)
    expect(errors[0].message).toContain('no %MX area at all')
    expect(errors[1].message).toContain('Nothing produces %QW on this target')
    expect(errors[2].message).toContain('the Device, Remote Devices or Servers branches')
    expect(errors[3].message).toContain('Compilation aborted')
  })
})

describe('runCompilePipeline — arduino direct path', () => {
  it('uploads to the physical board when isSimulator=false and not compileOnly', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(true)
    expect(port.uploadArduinoBoard).toHaveBeenCalledTimes(1)
  })

  it('runs the upload step on the arduino-cli path without a deviceContext (serial port comes from communicationPort)', async () => {
    // `deviceContext` is the editor-https / web-orchestrator
    // discriminator used by the runtime-v3/v4 transports — by the
    // time the pipeline reaches the Arduino-cli upload step, those
    // runtime branches have already returned, so deviceContext is
    // always undefined here.  Gating Arduino uploads on it was the
    // bug that surfaced as "uploads silently skipped" after the
    // VPP migration; the serial port for arduino-cli uploads comes
    // from `communicationPort`, not deviceContext.
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli' }), port, emit)
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(true)
    expect(port.uploadArduinoBoard).toHaveBeenCalledTimes(1)
  })

  it('returns success=false when uploadArduinoBoard reports failure', async () => {
    // arduino-direct upload path: deviceContext present, board picked,
    // but the port's upload fails (e.g. serial port busy).  The
    // pipeline must surface the failure with structured errors rather
    // than reporting a successful compile.
    const port = makePort({
      uploadArduinoBoard: jest.fn().mockResolvedValue({
        ok: false,
        errors: [{ message: 'avrdude: serial port busy', line: 0, column: 0, severity: 'error' }],
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(port.uploadArduinoBoard).toHaveBeenCalledTimes(1)
    expect(events.some((e) => /Failed to upload to Arduino board/.test(e.message))).toBe(true)
  })
})

describe('runCompilePipeline — runtime v4 path', () => {
  it('composes the v4 bundle and uploads when deviceContext is present + runtime is compatible', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(true)
    expect(port.checkRuntimeVersion).toHaveBeenCalledTimes(1)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
    // Arduino-cli compile is NOT invoked on the v4 path.
    expect(port.compileArduino).not.toHaveBeenCalled()
  })

  it('aborts when checkRuntimeVersion reports an incompatible runtime', async () => {
    mockedVersionGate.mockReturnValueOnce(false)
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: '4.0.5' }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events.some((e) => /too old|upgrade/i.test(e.message))).toBe(true)
  })

  // -------------------------------------------------------------------------
  // DOPE-448: the two floors the runtime and the VPP declare
  // -------------------------------------------------------------------------

  const v4Args = (overrides: Partial<RunCompilePipelineArgs> = {}) =>
    makeArgs({
      isSimulator: false,
      isRuntimeV4: true,
      boardRuntime: 'openplc-compiler',
      deviceContext: deviceContextFixture,
      // The host app injects its own version; `4.2.0` is low enough to be
      // refused by the floors below and high enough to clear the passing ones.
      editorVersion: '4.2.0',
      ...overrides,
    })

  it('aborts when the runtime declares a minEditorVersion above this editor', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({
        ok: true,
        version: 'v4.2.0',
        minEditorVersion: '4.2.1',
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(v4Args(), port, emit)

    expect(result.success).toBe(false)
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events.some((e) => /older than the runtime requires \(4\.2\.1\)/.test(e.message))).toBe(true)
  })

  // The second, independent way the gate stays inert: a caller that never
  // opts in. Web passes no `editorVersion` until its adapter wires one up,
  // and must keep uploading.
  it('uploads when the caller passes no editorVersion, even against a declared floor', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.2.0', minEditorVersion: '99.0.0' }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(v4Args({ editorVersion: undefined }), port, emit)

    expect(result.success).toBe(true)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
  })

  // This is every runtime currently in the field: it answers /api/version
  // only, so no floor reaches the pipeline. The gate must be completely
  // inert for them — that is what makes shipping this safe.
  const NO_FLOOR_DECLARED: Array<[string | null | undefined, string]> = [
    [undefined, 'the field is absent (runtime predates /api/capabilities)'],
    [null, 'the runtime declares no floor'],
  ]

  it.each(NO_FLOOR_DECLARED)('uploads normally when minEditorVersion is %p — %s', async (minEditorVersion) => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.1.7', minEditorVersion }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(v4Args(), port, emit)

    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(true)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
  })

  it('uploads when this editor satisfies the runtime-declared floor', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.2.0', minEditorVersion: '1.0.0' }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(v4Args(), port, emit)

    expect(result.success).toBe(true)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
  })

  it('aborts when the VPP requires a newer runtime than the device reports', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.1.7' }),
      packageVppPlugin: jest.fn().mockResolvedValue({ files: {}, minRuntimeVersion: '4.1.9' }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(v4Args(), port, emit)

    expect(result.success).toBe(false)
    // Blocked BEFORE the upload: the failure this prevents is a vendor plugin
    // that loads on a live PLC and dies at scan time.
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events.some((e) => /needs runtime 4\.1\.9 or newer/.test(e.message))).toBe(true)
  })

  it('uploads when the runtime satisfies the VPP floor', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.2.0' }),
      packageVppPlugin: jest.fn().mockResolvedValue({ files: {}, minRuntimeVersion: '4.1.9' }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(v4Args(), port, emit)

    expect(result.success).toBe(true)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
  })

  it('uploads when the board is not from a VPP (no floor declared)', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.1.7' }),
      packageVppPlugin: jest.fn().mockResolvedValue({ files: {}, minRuntimeVersion: null }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(v4Args(), port, emit)

    expect(result.success).toBe(true)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
  })

  it('compileOnly on v4 returns success without invoking checkRuntimeVersion or uploadRuntimeV4', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        compileOnly: true,
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(false)
    expect(port.checkRuntimeVersion).not.toHaveBeenCalled()
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
  })

  it('writes the v4 bundle to disk on the compileOnly path', async () => {
    // The bundle used to reach disk only as a side effect of uploadRuntimeV4,
    // which compileOnly returns before — so a compile-only build left a build
    // folder holding nothing but the VPP files.
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        compileOnly: true,
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
    expect(port.materializeRuntimeV4Bundle).toHaveBeenCalledTimes(1)
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    // Narrowed, not asserted: the port declares this method optional, and a `!`
    // here would turn "the mock was never wired up" into a confusing crash
    // inside jest's internals instead of a failed expectation.
    const materialize = port.materializeRuntimeV4Bundle
    if (!materialize) throw new Error('the test port must provide materializeRuntimeV4Bundle')
    const bundle = jest.mocked(materialize).mock.calls[0][0].bundle
    expect(Object.keys(bundle).length).toBeGreaterThan(0)
    expect(events.some((e) => e.message.includes('build artifact'))).toBe(true)
  })

  it('writes the v4 bundle on the upload path too, so both leave the same artifacts', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
    expect(port.materializeRuntimeV4Bundle).toHaveBeenCalledTimes(1)
    expect(port.uploadRuntimeV4).toHaveBeenCalledTimes(1)
  })

  it('aborts the build when the bundle cannot be written', async () => {
    // A build that reports success while its artifacts are missing is worse
    // than one that fails.
    const port = makePort({
      materializeRuntimeV4Bundle: jest.fn().mockResolvedValue({
        written: 0,
        errors: [{ message: 'EACCES: permission denied', line: 0, column: 0, severity: 'error' }],
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        compileOnly: true,
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(false)
    expect(result.errors?.[0].message).toContain('EACCES')
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events.some((e) => e.message.includes('Could not write the Runtime v4 build artifacts'))).toBe(true)
  })

  it('skips the write on a platform that does not implement it', async () => {
    // Web has no project build directory; the pipeline must not require one.
    const port = makePort({ materializeRuntimeV4Bundle: undefined })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        compileOnly: true,
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )

    expect(result.success).toBe(true)
  })

  it('returns warning + success=true when deviceContext is missing on v4', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(false)
    expect(events.some((e) => e.level === 'warning' && /not configured/i.test(e.message))).toBe(true)
  })

  it('invokes packageVppPlugin on v4 after composeRuntimeV4Bundle, before uploadRuntimeV4', async () => {
    // The pre-refactor compileProgram called handleVendorPluginPackaging
    // unconditionally on the v4 path between bundle compose and upload;
    // the handler self-gated on whether the board is from a VPP package.
    // Mirror that ordering through the port.
    const callOrder: string[] = []
    const port = makePort({
      packageVppPlugin: jest.fn().mockImplementation(async () => {
        callOrder.push('vpp')
        return { files: {} }
      }),
      uploadRuntimeV4: jest.fn().mockImplementation(async () => {
        callOrder.push('upload')
        return { ok: true }
      }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'SLM-RP4',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(port.packageVppPlugin).toHaveBeenCalledWith(
      {
        boardTarget: 'SLM-RP4',
        screenConfigInputs: { vppExtensions: {}, debugMapContent: '{}', instances: [] },
      },
      expect.any(Function),
    )
    expect(callOrder).toEqual(['vpp', 'upload'])
  })

  it('merges packageVppPlugin files into the bundle passed to uploadRuntimeV4', async () => {
    const port = makePort({
      packageVppPlugin: jest.fn().mockResolvedValue({
        files: {
          'vpp_plugins.conf': 'slm_rp4_plugin,./build/vpp/libslm_rp4_plugin.so,1,1,./build/vpp/slm_rp4_plugin.json,\n',
          'conf/slm_rp4_plugin.json': '{"vendor":"slm","modules":[]}',
          'vpp_plugin/Makefile': 'all:\n\tgcc -c plugin.c\n',
          'vpp_plugin/checksum.sha256': 'cafef00d\n',
        },
      }),
    })
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        boardTarget: 'SLM-RP4',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    const uploadedBundle = (port.uploadRuntimeV4 as jest.Mock).mock.calls[0][0].bundle as Record<string, string>
    expect(uploadedBundle['vpp_plugins.conf']).toMatch(/^slm_rp4_plugin,/)
    expect(uploadedBundle['conf/slm_rp4_plugin.json']).toContain('"vendor":"slm"')
    expect(uploadedBundle['vpp_plugin/Makefile']).toContain('gcc -c plugin.c')
    expect(uploadedBundle['vpp_plugin/checksum.sha256']).toBe('cafef00d\n')
  })

  it('emits a log entry reporting the number of VPP plugin files merged into the bundle', async () => {
    // Pins the log line at pipeline.ts:466 that runs when VPP
    // packaging returns a non-empty file map.  Acts as a regression
    // guard for the "Merged N VPP plugin file(s) into bundle" UX —
    // without this assertion the count never gets exercised.
    const port = makePort({
      packageVppPlugin: jest.fn().mockResolvedValue({
        files: {
          'vpp_plugins.conf': 'slm,./build/vpp/libslm.so,1,1,./build/vpp/slm.json,\n',
          'conf/slm.json': '{}',
        },
      }),
    })
    const { events, emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(events.some((e) => /Merged 2 VPP plugin file\(s\) into bundle/.test(e.message))).toBe(true)
  })

  it('passes the project task instances through to generateRuntimeConfs in the expected shape', async () => {
    // Covers the `instances.map(inst => ({name, task, program}))`
    // lambda at pipeline.ts:410-417 — the v4 path's instance
    // remapping that feeds `generateRuntimeConfs`.  An empty default
    // fixture leaves the lambda body uncovered; this test populates
    // a real instance and asserts the remapped shape on the way out.
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
        projectData: {
          ...projectDataFixture,
          configuration: {
            resource: {
              tasks: [],
              instances: [{ name: 'main0', task: 'MainTask', program: 'main' }],
              globalVariables: [],
            },
          },
        } as never,
      }),
      port,
      emit,
    )
    expect(mockedConfs).toHaveBeenCalledTimes(1)
    const passedInstances = mockedConfs.mock.calls[0][0].instances
    expect(passedInstances).toEqual([{ name: 'main0', task: 'MainTask', program: 'main' }])
  })

  it('probes the runtime before the confs and hands its version to generateRuntimeConfs', async () => {
    const port = makePort({ checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: 'v4.3.0' }) })
    const { events, emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(port.checkRuntimeVersion).toHaveBeenCalledTimes(1)
    expect(mockedConfs.mock.calls[0][0].runtimeVersion).toBe('v4.3.0')
    const stages = events.map((e) => e.stage)
    expect(stages.indexOf('runtime-version')).toBeLessThan(stages.indexOf('confs'))
  })

  it('hands a null runtime version to generateRuntimeConfs on compile-only and deviceless builds', async () => {
    const v4 = { isSimulator: false, isRuntimeV4: true, boardRuntime: 'openplc-compiler' }
    await runCompilePipeline(
      makeArgs({ ...v4, compileOnly: true, deviceContext: deviceContextFixture }),
      makePort(),
      captureEvents().emit,
    )
    await runCompilePipeline(makeArgs({ ...v4, deviceContext: undefined }), makePort(), captureEvents().emit)
    expect(mockedConfs.mock.calls.map((call) => call[0].runtimeVersion)).toEqual([null, null])
  })

  it('aborts the v4 upload when packageVppPlugin reports errors', async () => {
    const port = makePort({
      packageVppPlugin: jest.fn().mockResolvedValue({
        files: {},
        errors: [{ message: 'VPP packaging exploded', line: 0, column: 0, severity: 'error' }],
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events.some((e) => /VPP plugin packaging failed/i.test(e.message))).toBe(true)
  })
})

describe('runCompilePipeline — runtime v3 path', () => {
  it('uploads via uploadRuntimeV3 (skips arduino-cli compile)', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV3: true,
        boardRuntime: 'arduino-cli',
        boardTarget: 'OpenPLC Runtime v3',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(true)
    expect(port.uploadRuntimeV3).toHaveBeenCalledTimes(1)
    expect(port.compileArduino).not.toHaveBeenCalled()
  })

  it('compileOnly on v3 returns success without invoking uploadRuntimeV3', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV3: true,
        boardRuntime: 'arduino-cli',
        boardTarget: 'OpenPLC Runtime v3',
        compileOnly: true,
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(false)
    expect(port.uploadRuntimeV3).not.toHaveBeenCalled()
  })

  it('warns + skips upload when v3 deviceContext is missing', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV3: true,
        boardRuntime: 'arduino-cli',
        boardTarget: 'OpenPLC Runtime v3',
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(false)
    expect(port.uploadRuntimeV3).not.toHaveBeenCalled()
    expect(events.some((e) => e.level === 'warning' && /v3 not configured/i.test(e.message))).toBe(true)
  })

  it('returns success=false when uploadRuntimeV3 reports failure', async () => {
    const port = makePort({
      uploadRuntimeV3: jest.fn().mockResolvedValue({ ok: false }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV3: true,
        boardRuntime: 'arduino-cli',
        boardTarget: 'OpenPLC Runtime v3',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
  })
})

describe('runCompilePipeline — strucpp informational outputs', () => {
  it('emits splitterFallbackMessage when strucpp reports one', async () => {
    mockedStrucpp.mockReturnValueOnce({
      success: true,
      files: [{ name: 'debug-map.json', content: '{}' }],
      errors: [],
      warnings: [],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: 'Falling back to monolithic compile (POU offsets unavailable).',
      debugMapSummary: null,
      retainBlobSize: null,
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    expect(
      events.some((e) => e.stage === 'st' && /Falling back to monolithic/.test(e.message) && e.level === 'info'),
    ).toBe(true)
  })

  it('emits debugMapSummary when strucpp reports one', async () => {
    mockedStrucpp.mockReturnValueOnce({
      success: true,
      files: [{ name: 'debug-map.json', content: '{}' }],
      errors: [],
      warnings: [],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: 'Debug map: 42 leaves in 3 arrays',
      retainBlobSize: null,
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    expect(events.some((e) => e.stage === 'st' && /Debug map: 42/.test(e.message))).toBe(true)
  })

  it('forwards strucpp warnings as level=warning events', async () => {
    mockedStrucpp.mockReturnValueOnce({
      success: true,
      files: [{ name: 'debug-map.json', content: '{}' }],
      errors: [],
      warnings: [
        { formatted: 'unused variable foo', raw: {} as never },
        { formatted: 'shadowed identifier bar', raw: {} as never },
      ],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: null,
      retainBlobSize: null,
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    const warningEvents = events.filter((e) => e.level === 'warning')
    expect(warningEvents.map((e) => e.message)).toEqual(
      expect.arrayContaining(['unused variable foo', 'shadowed identifier bar']),
    )
  })

  it('emits an "unknown warning" placeholder when a strucpp warning has no formatted text', async () => {
    mockedStrucpp.mockReturnValueOnce({
      success: true,
      files: [{ name: 'debug-map.json', content: '{}' }],
      errors: [],
      // `?? `-fallback fires on nullish values (undefined/null), not
      // empty strings — pass undefined to exercise the unknown-warning
      // path.
      warnings: [{ formatted: undefined as never, raw: {} as never }],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: null,
      retainBlobSize: null,
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    expect(events.some((e) => e.level === 'warning' && /unknown warning/.test(e.message))).toBe(true)
  })
})

describe('runCompilePipeline — boardEntry shape variants', () => {
  it('handles a boardEntry with no platform field', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        boardEntry: { platform: '', core: '' },
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
  })
})

describe('runCompilePipeline — missing core hint', () => {
  const failWith = (message: string) =>
    makePort({
      compileArduino: jest.fn().mockResolvedValue({
        ok: false,
        errors: [{ message, line: 0, column: 0, severity: 'error' }],
      }),
    })
  const lastMessage = (events: PipelineProgressEvent[]) => events[events.length - 1]?.message ?? ''

  it('points the desktop user at Reinstall when the board core is missing', async () => {
    const port = failWith("Error during build: Platform 'FACTS:stm32' not found: platform not installed")
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli', dependencyHintSurface: 'desktop' }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(lastMessage(events)).toContain('File > Board Package Manager...')
    expect(events[events.length - 1].level).toBe('error')
  })

  it('points the CLI user at packages install when the board core is missing', async () => {
    const port = failWith("Error during build: Platform 'FACTS:stm32' not found: platform not installed")
    const { events, emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli', dependencyHintSurface: 'cli' }),
      port,
      emit,
    )
    expect(lastMessage(events)).toContain('openplc-cli packages install <file.vpp>')
  })

  it("adds no hint for a missing header, which may be the user's own include", async () => {
    const port = failWith('src/c_blocks_code.cpp:3:10: fatal error: NotInstalled.h: No such file or directory')
    const { events, emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli', dependencyHintSurface: 'desktop' }),
      port,
      emit,
    )
    expect(lastMessage(events)).toBe('Stopping compilation process.')
  })

  it('adds no hint for a compile error that is not a missing core', async () => {
    const port = failWith("src/generated.cpp:12:5: error: 'foo' was not declared in this scope")
    const { events, emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli', dependencyHintSurface: 'desktop' }),
      port,
      emit,
    )
    expect(lastMessage(events)).toBe('Stopping compilation process.')
  })

  it('adds no hint when the host asks for none', async () => {
    const port = failWith("Error during build: Platform 'FACTS:stm32' not found: platform not installed")
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli' }), port, emit)
    expect(lastMessage(events)).toBe('Stopping compilation process.')
  })
})

// ---------------------------------------------------------------------------
// Error paths
// ---------------------------------------------------------------------------

describe('runCompilePipeline — failure propagation', () => {
  it('returns success=false when transpileToSt reports failure', async () => {
    const port = makePort({
      transpileToSt: jest.fn().mockResolvedValue({
        ok: false,
        errors: [{ message: 'bad xml', line: 1, column: 1, severity: 'error' }],
      }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs(), port, emit)
    expect(result.success).toBe(false)
    expect(port.compileArduino).not.toHaveBeenCalled()
  })

  it('returns success=false when strucpp reports failure', async () => {
    mockedStrucpp.mockReturnValueOnce({
      success: false,
      files: [],
      errors: [
        {
          formatted: 'unknown symbol foo',
          raw: { message: 'unknown symbol foo', line: 1, column: 1, severity: 'error' } as never,
        },
      ],
      warnings: [],
      md5Hash: '',
      splitterFallbackMessage: null,
      debugMapSummary: null,
      retainBlobSize: null,
    })
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs(), port, emit)
    expect(result.success).toBe(false)
    expect(port.compileArduino).not.toHaveBeenCalled()
  })

  it('returns success=false when compileArduino reports failure', async () => {
    const port = makePort({
      compileArduino: jest.fn().mockResolvedValue({
        ok: false,
        errors: [{ message: 'linker error', line: 1, column: 1, severity: 'error' }],
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli' }), port, emit)
    expect(result.success).toBe(false)
    const messages = events.filter((e) => e.stage === 'arduino-compile').map((e) => e.message)
    expect(messages).toContain('Arduino compilation failed:')
    expect(messages).toContain('linker error')
    expect(events.some((e) => e.message.startsWith('STruC++'))).toBe(false)
  })

  it('returns success=false when the simulator module does not compile', async () => {
    const port = makePort({
      compileToWasm: jest.fn().mockResolvedValue({
        ok: false,
        error: 'Compilation failed in 1 of 3 file(s)',
        stats: { units: 3, cached: 0 },
        diagnostics: [
          { message: "src/c_blocks_code.cpp:3:1: error: use of undeclared identifier 'PORTB'", level: 'error' },
        ],
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs(), port, emit)
    expect(result.success).toBe(false)
    expect(events.some((e) => e.stage === 'simulator-compile' && e.message === 'Simulator compilation failed.')).toBe(
      true,
    )
    expect(port.compileArduino).not.toHaveBeenCalled()
  })

  it('fails the simulator build before compiling when the skeleton has no simulator support files', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({ firmwareSkeleton: { 'examples/Baremetal/Baremetal.ino': '// sketch' } }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(port.compileToWasm).not.toHaveBeenCalled()
    expect(events.some((e) => e.stage === 'simulator-compile' && e.message.includes('wasm-sim/sim_main.cpp'))).toBe(
      true,
    )
  })

  it('returns success=false when uploadRuntimeV4 reports failure', async () => {
    const port = makePort({
      uploadRuntimeV4: jest.fn().mockResolvedValue({ ok: false, errors: [] }),
    })
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
  })

  it('returns success=false when generateRuntimeConfs throws (OPC-UA / EtherCAT failure)', async () => {
    // Pipeline wraps the v4 conf-generation step in a try/catch so a
    // failed EtherCAT or OPC-UA validator surfaces as a clean
    // `success: false` rather than crashing the IPC channel.  Mock
    // `generateRuntimeConfs` to throw so we exercise the catch path
    // deterministically — the underlying validators have their own
    // exhaustive throw-case suites (validate-ethercat-config.test.ts,
    // generate-confs.test.ts).
    mockedStrucpp.mockReturnValueOnce({
      success: true,
      files: [{ name: 'debug-map.json', content: '{}' }],
      errors: [],
      warnings: [],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: null,
      retainBlobSize: null,
    })
    mockedConfs.mockImplementationOnce(() => {
      throw new Error('EtherCAT validator: vendor id missing on slave #0')
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    // The original throw message rides through the error event so
    // the user can see which validator complained.
    expect(events.some((e) => /EtherCAT validator/.test(e.message))).toBe(true)
    // And we never reached the upload step.
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Side effects
// ---------------------------------------------------------------------------

describe('runCompilePipeline — side effects', () => {
  it('calls cacheDebugData with the strucpp MD5 + debug-map.json content', async () => {
    const cacheDebugData = jest.fn()
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(makeArgs({ cacheDebugData }), port, emit)
    expect(cacheDebugData).toHaveBeenCalledWith('a'.repeat(32), '{}')
  })

  it('emits a done event with level=info on successful completion', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    const done = events.find((e) => e.stage === 'done')
    expect(done).toBeDefined()
    expect(done?.level).toBe('info')
  })

  it('emits per-error events with structured compileError payloads on transpile failure', async () => {
    const port = makePort({
      transpileToSt: jest.fn().mockResolvedValue({
        ok: false,
        errors: [
          { message: 'bad syntax', line: 5, column: 3, severity: 'error' },
          { message: 'undefined symbol', line: 7, column: 2, severity: 'error' },
        ],
      }),
    })
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    const errorEvents = events.filter((e) => e.compileError !== undefined)
    expect(errorEvents).toHaveLength(2)
  })

  it("forwards generateRuntimeConfs's log callback to emit at the 'confs' stage", async () => {
    // Covers the `log: (message, level) => emit({...})` lambda at
    // pipeline.ts:417.  Atomic conf generators surface validation
    // diagnostics through this callback (warnings about dropped
    // OPC-UA refs, info about EtherCAT vendor lookups, etc.); we
    // need to verify the pipeline wires the callback into the emit
    // channel so those diagnostics reach the console panel.
    mockedConfs.mockImplementationOnce((input) => {
      input.log('dropped variable foo because bar', 'error')
      input.log('opcua found 5 nodes', 'info')
      return {
        modbusSlave: '',
        modbusMaster: '',
        s7Comm: '',
        opcUa: null,
        ethercat: '',
        ethercatBusconfig: null,
        ethercatIomapping: null,
      }
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    const confsEvents = events.filter((e) => e.stage === 'confs')
    expect(confsEvents.some((e) => e.message === 'dropped variable foo because bar' && e.level === 'error')).toBe(true)
    expect(confsEvents.some((e) => e.message === 'opcua found 5 nodes' && e.level === 'info')).toBe(true)
  })

  it('outer try/catch wraps unhandled exceptions in an error event (Error instance)', async () => {
    // Covers the runCompilePipeline (outer) catch at pipeline.ts:258-267
    // — the bail path for any throw the inner orchestrator didn't
    // already convert to a structured failure.  Force a port method to
    // throw and assert we get the canonical "Unhandled pipeline error"
    // event + a clean `success: false` rather than an unhandled
    // rejection that hangs the IPC channel.
    const port = makePort({
      computeMd5: jest.fn().mockImplementation(() => {
        throw new Error('crypto subsystem unavailable')
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(events.some((e) => /Unhandled pipeline error: crypto subsystem unavailable/.test(e.message))).toBe(true)
    expect(events.some((e) => e.message === 'Stopping compilation process.')).toBe(true)
  })

  it('outer try/catch wraps unhandled non-Error throws by stringifying them', async () => {
    // Same catch as above, but the thrown value is NOT an Error
    // instance — exercises the `String(error)` branch in the catch.
    const port = makePort({
      computeMd5: jest.fn().mockImplementation(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'plain string throw'
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(events.some((e) => /Unhandled pipeline error: plain string throw/.test(e.message))).toBe(true)
  })

  it('port methods can stream log lines through the PlatformLog callback they receive', async () => {
    // Covers the `(message, level) => emit({stage, message, level})`
    // lambda makePlatformLog returns (pipeline.ts:209).  Port methods
    // receive that callback as their second arg and call it whenever
    // they want a log line on the console panel.  Tests that mock
    // ports with `vi.fn()` never invoke the callback, leaving the
    // lambda body uncovered — this test pins the wiring explicitly.
    const port = makePort({
      transpileToSt: jest.fn().mockImplementation(async (_args, log) => {
        log('transpiler started', 'info')
        log('transpiler: parsed 5 POUs', 'info')
        return { ok: true, programSt: 'PROGRAM main\nEND_PROGRAM' }
      }),
    })
    const { events, emit } = captureEvents()
    await runCompilePipeline(makeArgs(), port, emit)
    const stEvents = events.filter((e) => e.stage === 'st')
    expect(stEvents.some((e) => e.message === 'transpiler started' && e.level === 'info')).toBe(true)
    expect(stEvents.some((e) => e.message === 'transpiler: parsed 5 POUs' && e.level === 'info')).toBe(true)
  })
})

// --- the project-snapshot capability reaches the upload ----------------------
//
// The runtime advertises `projectSnapshot` at `/api/capabilities` and the
// pre-upload probe already reads it. The upload step is what acts on it, so the
// value has to survive the trip: without this the flag is read and dropped, and
// the editor builds an archive for a device that discards it.

describe('project-snapshot capability', () => {
  it('tells the upload step when the runtime stores source projects', async () => {
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: '4.2.0', supportsProjectSnapshot: true }),
    })

    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )

    expect(port.uploadRuntimeV4).toHaveBeenCalledWith(
      expect.objectContaining({ supportsProjectSnapshot: true }),
      expect.anything(),
    )
  })

  it('tells the upload step when it does not', async () => {
    // Every runtime predating the feature. The upload step skips building the
    // archive and says why, rather than sending one into a device that drops it.
    const port = makePort({
      checkRuntimeVersion: jest.fn().mockResolvedValue({ ok: true, version: '4.1.0', supportsProjectSnapshot: false }),
    })

    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        isRuntimeV4: true,
        boardRuntime: 'openplc-compiler',
        deviceContext: deviceContextFixture,
      }),
      port,
      emit,
    )

    expect(port.uploadRuntimeV4).toHaveBeenCalledWith(
      expect.objectContaining({ supportsProjectSnapshot: false }),
      expect.anything(),
    )
  })
})

/**
 * A firmware build serves exactly one Modbus slave: `modbus.slaveid` is a single
 * global and `init_mbregs` is called once. The selector that DETECTS the clash
 * was covered; the refusal that acts on it was not, and the refusal is what the
 * user meets.
 */
describe('runCompilePipeline — two enabled Modbus servers', () => {
  const twoServers = [
    {
      name: 'mb_one',
      protocol: 'modbus-tcp',
      modbusSlaveConfig: { enabled: true, transports: ['rtu'], networkInterface: '0.0.0.0', port: 502 },
    },
    {
      name: 'mb_two',
      protocol: 'modbus-tcp',
      modbusSlaveConfig: { enabled: true, transports: ['tcp'], networkInterface: '0.0.0.0', port: 502 },
    },
  ]

  const withServers = () => ({
    ...projectDataFixture,
    servers: twoServers as unknown as typeof projectDataFixture.servers,
  })

  it('refuses the build and names both, so the user knows which to turn off', async () => {
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        projectData: withServers(),
        boardTarget: 'ESP32',
        boardRuntime: 'arduino-cli',
        boardEntry: { platform: 'esp32:esp32:esp32', core: 'esp32:esp32', define: [], compiler: 'arduino-cli' },
        isSimulator: false,
      }),
      makePort(),
      emit,
    )

    expect(result.success).toBe(false)
    const refusal = events.find((event) => event.message.includes('one Modbus server'))
    expect(refusal?.message).toContain('mb_one')
    expect(refusal?.message).toContain('mb_two')
  })

  it('lets a target that never reads the selection build anyway', async () => {
    // The simulator takes its Modbus from a fixed block and Runtime v4 hosts the
    // servers itself. Refusing them would block work on a project merely passing
    // between targets, which is the reason the refusal lives here and not at
    // creation.
    const { emit } = captureEvents()
    const result = await runCompilePipeline(makeArgs({ projectData: withServers() }), makePort(), emit)
    expect(result.success).toBe(true)
  })

  it('lets a target that serves no Modbus slave build with several configured', async () => {
    // Runtime v3 receives neither `conf/modbus_slave.json` nor a Modbus macro,
    // and the build already says the server configurations will be ignored.
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        projectData: withServers(),
        boardTarget: 'OpenPLC Runtime v3',
        boardRuntime: 'openplc-compiler',
        boardEntry: {
          platform: 'openplc:runtime',
          core: 'openplc:runtime',
          define: [],
          compiler: 'openplc-compiler',
          capabilities: { modbusTcpServer: false, modbusRtuServer: false },
        },
        isSimulator: false,
        isRuntimeV3: true,
      }),
      makePort(),
      emit,
    )

    expect(result.success).toBe(true)
    expect(events.find((event) => event.message.includes('one Modbus server'))).toBeUndefined()
  })
})

describe('runCompilePipeline — RTOS mode', () => {
  // Every ESP32 has FreeRTOS, so RTOS support comes from the core; whether a
  // build uses it is the board's switch in vendorScreenData.
  const esp32Entry = { platform: 'esp32:esp32:esp32s3', core: 'esp32:esp32', compiler: 'arduino-cli' }
  const rtosOn = { rtos: { enabled: true } }

  function projectWithTasks(tasks: PLCProjectData['configuration']['resource']['tasks']): PLCProjectData {
    const { configuration } = projectDataFixture
    return {
      ...projectDataFixture,
      configuration: { ...configuration, resource: { ...configuration.resource, tasks } },
    }
  }

  async function compileFiles(overrides: Partial<RunCompilePipelineArgs>) {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({ isSimulator: false, boardRuntime: 'arduino-cli', compileOnly: true, ...overrides }),
      port,
      emit,
    )
    const files = port.compileArduino.mock.calls[0]?.[0].files
    return { result, events, files }
  }

  it('emits rtos_config.h for an ESP32 board with the switch on', async () => {
    const { result, files } = await compileFiles({ boardEntry: esp32Entry, vendorScreenData: rtosOn })
    expect(result.success).toBe(true)
    expect(files?.['src/rtos_config.h']).toContain('#define OPENPLC_RTOS 1')
    expect(files?.['src/rtos_config.h']).toContain('#define OPENPLC_RTOS_FREERTOS_ESP32 1')
  })

  it('builds in RTOS mode by default, with the switch untouched', async () => {
    const { result, files } = await compileFiles({ boardEntry: esp32Entry, vendorScreenData: {} })
    expect(result.success).toBe(true)
    expect(files?.['src/rtos_config.h']).toContain('#define OPENPLC_RTOS 1')
  })

  it('builds the single loop, and says why, when only the default asked for RTOS mode', async () => {
    // On the default, an interval off the tick falls back to the single loop
    // instead of failing the build.
    const { result, events, files } = await compileFiles({
      boardEntry: esp32Entry,
      vendorScreenData: {},
      projectData: projectWithTasks([{ name: 'fast', triggering: 'Cyclic', interval: 'T#500us', priority: 0 }]),
    })
    expect(result.success).toBe(true)
    expect(files).not.toHaveProperty(['src/rtos_config.h'])
    expect(
      events.some(
        (event) =>
          event.level === 'warning' && /fast \(T#500us\)/.test(event.message) && /single scan loop/.test(event.message),
      ),
    ).toBe(true)
  })

  it('leaves the skeleton stub when the switch is off', async () => {
    const { files } = await compileFiles({ boardEntry: esp32Entry, vendorScreenData: { rtos: { enabled: false } } })
    expect(files).not.toHaveProperty(['src/rtos_config.h'])
  })

  it('never emits it for a core the firmware has no RTOS backend for', async () => {
    const avrEntry = { platform: 'arduino:avr:mega', core: 'arduino:avr', compiler: 'arduino-cli' }
    const { files } = await compileFiles({ boardEntry: avrEntry, vendorScreenData: rtosOn })
    expect(files).not.toHaveProperty(['src/rtos_config.h'])
  })

  it('never emits it for the in-process simulator', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: true,
        boardRuntime: 'simulator',
        boardEntry: { ...esp32Entry, compiler: 'simulator' },
        vendorScreenData: rtosOn,
        compileOnly: true,
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(port.compileArduino).not.toHaveBeenCalled()
    expect(simulatorRequestFiles(port)).not.toHaveProperty(['src/rtos_config.h'])
  })

  it('refuses a task period the RTOS tick cannot divide, naming the task', async () => {
    const { result, events, files } = await compileFiles({
      boardEntry: esp32Entry,
      vendorScreenData: rtosOn,
      projectData: projectWithTasks([
        { name: 'main', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 },
        { name: 'fast', triggering: 'Cyclic', interval: 'T#500us', priority: 1 },
      ]),
    })
    expect(result.success).toBe(false)
    expect(files).toBeUndefined()
    expect(events.some((event) => event.level === 'error' && /fast \(T#500us\)/.test(event.message))).toBe(true)
  })

  // A task's Core setting: the cores the board has, in RTOS mode only, and a
  // project with a task on a core is never built as the single loop.
  describe('task cores', () => {
    const pinned = (core: number, interval = 'T#20ms') =>
      projectWithTasks([
        { name: 'main', triggering: 'Cyclic', interval: 'T#50ms', priority: 0 },
        { name: 'net', triggering: 'Cyclic', interval, priority: 1, core },
      ])
    const errorMatching = (events: { level: string; message: string }[], pattern: RegExp) =>
      events.some((event) => event.level === 'error' && pattern.test(event.message))

    it('refuses a core the board does not have, naming the task', async () => {
      const { result, events, files } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData: pinned(2),
      })
      expect(result.success).toBe(false)
      expect(files).toBeUndefined()
      expect(errorMatching(events, /net is set to core 2.*cores 0-1/)).toBe(true)
    })

    it('refuses a core with RTOS mode switched off', async () => {
      const { result, events } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: { rtos: { enabled: false } },
        projectData: pinned(0),
      })
      expect(result.success).toBe(false)
      expect(errorMatching(events, /net \(core 0\).*RTOS mode/)).toBe(true)
    })

    it('stops, rather than building the single loop, when RTOS mode cannot schedule a pinned project', async () => {
      const { result, events, files } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData: pinned(0, 'T#500us'),
      })
      expect(result.success).toBe(false)
      expect(files).toBeUndefined()
      expect(errorMatching(events, /net \(T#500us\).*set it to Auto/)).toBe(true)
    })
  })

  // A task's "Stop PLC if stuck" and "Stack": RTOS mode only, a stack within
  // the board's range, and a project with either is never built as the loop.
  describe('task stuck and stack settings', () => {
    const withSettings = (settings: { stopOnStuck?: boolean; stack?: number }, interval = 'T#100ms') =>
      projectWithTasks([
        { name: 'logic', triggering: 'Cyclic', interval: 'T#50ms', priority: 0 },
        { name: 'comms', triggering: 'Cyclic', interval, priority: 1, ...settings },
      ])
    const errorMatching = (events: { level: string; message: string }[], pattern: RegExp) =>
      events.some((event) => event.level === 'error' && pattern.test(event.message))

    it('builds them in RTOS mode, written to the program as the task pragma', async () => {
      const { result, files } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData: withSettings({ stopOnStuck: false, stack: 16384 }),
      })
      expect(result.success).toBe(true)
      expect(files?.['src/rtos_config.h']).toContain('#define OPENPLC_RTOS 1')
    })

    it('refuses a stack outside the board range, naming the task', async () => {
      const { result, events, files } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData: withSettings({ stack: 2048 }),
      })
      expect(result.success).toBe(false)
      expect(files).toBeUndefined()
      expect(errorMatching(events, /comms is set to a 2048 byte stack.*4096 to 65536/)).toBe(true)
    })

    it('refuses them with RTOS mode switched off', async () => {
      const { result, events } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: { rtos: { enabled: false } },
        projectData: withSettings({ stopOnStuck: false }),
      })
      expect(result.success).toBe(false)
      expect(errorMatching(events, /need RTOS mode.*comms \(Stop PLC if stuck: No\)/)).toBe(true)
    })

    it('stops, rather than building the single loop, when RTOS mode cannot schedule such a project', async () => {
      const { result, files } = await compileFiles({
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData: withSettings({ stopOnStuck: false }, 'T#500us'),
      })
      expect(result.success).toBe(false)
      expect(files).toBeUndefined()
    })
  })
})

describe('runCompilePipeline — RTOS mode, several tasks', () => {
  const esp32Entry = { platform: 'esp32:esp32:esp32s3', core: 'esp32:esp32', compiler: 'arduino-cli' }

  function projectWith(
    tasks: PLCProjectData['configuration']['resource']['tasks'],
    instances: PLCProjectData['configuration']['resource']['instances'],
  ): PLCProjectData {
    const { configuration } = projectDataFixture
    return {
      ...projectDataFixture,
      configuration: { ...configuration, resource: { ...configuration.resource, tasks, instances } },
    }
  }

  async function compile(projectData: PLCProjectData) {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: esp32Entry,
        vendorScreenData: { rtos: { enabled: true } },
        projectData,
        // The bundled STruC++ runtime, which a threaded build has to patch.
        firmwareSkeleton: {
          'examples/Baremetal/Baremetal.ino': '// sketch',
          'src/iec_global.hpp': '// global\n',
          'src/iec_std_lib.hpp': '// std\n',
        },
      }),
      port,
      emit,
    )
    return { result, events, files: port.compileArduino.mock.calls[0]?.[0].files }
  }

  it('builds the single loop instead when only the default asked for RTOS mode', async () => {
    const tasks = Array.from({ length: 9 }, (_, i) => ({
      name: `T${i}`,
      triggering: 'Cyclic' as const,
      interval: 'T#10ms',
      priority: 0,
    }))
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData: projectWith(tasks, []),
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(port.compileArduino.mock.calls[0]?.[0].files).not.toHaveProperty(['src/rtos_config.h'])
    expect(events.some((event) => event.level === 'warning' && /room for 8/.test(event.message))).toBe(true)
  })

  // A bundled STruC++ runtime that takes its locks and IEC time from the RTOS.
  const PLATFORM_THREADS_SKELETON = {
    'examples/Baremetal/Baremetal.ino': '// sketch',
    'src/iec_global.hpp': 'extern "C" void *strucpp_platform_mutex_create(void);\n',
    'src/iec_std_lib.hpp': 'extern "C" int64_t *strucpp_platform_current_time_slot(void);\n',
  }

  async function compileStm32(firmwareSkeleton?: Record<string, string>) {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: {
          platform: 'STMicroelectronics:stm32:GenF4:pnum=BLACKPILL_F411CE',
          core: 'STMicroelectronics:stm32',
          compiler: 'arduino-cli',
        },
        vendorScreenData: {},
        projectData: projectWith(
          [
            { name: 'MainTask', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 },
            { name: 'NET_TASK', triggering: 'Cyclic', interval: 'T#1ms', priority: 1 },
          ],
          [],
        ),
        ...(firmwareSkeleton ? { firmwareSkeleton } : {}),
      }),
      port,
      emit,
    )
    return { result, events, port, files: port.compileArduino.mock.calls[0]?.[0].files }
  }

  it('gives each task a thread on an STM32 through the RTOS', async () => {
    const { result, port, files } = await compileStm32(PLATFORM_THREADS_SKELETON)
    expect(result.success).toBe(true)
    const header = files?.['src/rtos_config.h']
    expect(header).toContain('#define OPENPLC_RTOS_FREERTOS_STM32 1')
    expect(header).toContain('#define STRUCPP_THREADED 1')
    expect(header).toContain('#define STRUCPP_PLATFORM_THREADS 1')
  })

  it('selects FreeRTOS on a Pico for the compile, its pre-compile and the upload', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: false,
        communicationPort: '/dev/ttyACM0',
        boardEntry: { platform: 'rp2040:rp2040:rpipico', core: 'rp2040:rp2040', compiler: 'arduino-cli' },
        vendorScreenData: {},
        projectData: projectWith([{ name: 'MainTask', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 }], []),
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    const compileArgs = port.compileArduino.mock.calls[0]?.[0]
    expect(compileArgs?.boardOptions).toEqual({ os: 'freertos' })
    // The argv (what web's compile service runs) names the board with it too.
    expect(jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)?.[0].platform).toBe(
      'rp2040:rp2040:rpipico:os=freertos',
    )
    expect(compileArgs?.files['src/rtos_config.h']).toContain('#define OPENPLC_RTOS_FREERTOS_RP2040 1')
    expect(port.uploadArduinoBoard.mock.calls[0]?.[0].fqbn).toBe('rp2040:rp2040:rpipico:os=freertos')
  })

  it('builds the Uno R4 with the FreeRTOS settings RTOS mode needs, in every file', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: {
          platform: 'arduino:renesas_uno:unor4wifi',
          core: 'arduino:renesas_uno',
          compiler: 'arduino-cli',
          cxx_flags: ['-fno-rtti'],
        },
        vendorScreenData: {},
        projectData: projectWith([{ name: 'MainTask', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 }], []),
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(port.compileArduino.mock.calls[0]?.[0].extraFlags).toContain('-DconfigUSE_MUTEXES=1')
    const entry = jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)?.[0]
    expect(entry?.c_flags).toContain('-DconfigUSE_MUTEXES=1')
    expect(entry?.cxx_flags).toEqual(expect.arrayContaining(['-fno-rtti', '-DconfigUSE_MUTEXES=1']))
  })

  describe('keep build output (DeviceConfiguration.buildOutput)', () => {
    const board = { platform: 'esp32:esp32:esp32s3', core: 'esp32:esp32', compiler: 'arduino-cli' }
    const kept = { folder: '/p/output/b/2026-10-16_140509_aaaaaaaa', files: ['firmware.bin', 'build.json'] }

    it('keeps a successful board build, describing it in build.json', async () => {
      const keepBuildOutput = jest.fn().mockResolvedValue(kept)
      const port = makePort({ keepBuildOutput })
      const { events, emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          boardTarget: 'ModBee Node UIO',
          compileOnly: true,
          boardEntry: board,
          buildOutput: { keep: true, count: 3 },
          editorVersion: '4.3.2',
        }),
        port,
        emit,
      )
      expect(result.success).toBe(true)
      expect(keepBuildOutput).toHaveBeenCalledTimes(1)
      const [args] = keepBuildOutput.mock.calls[0]
      expect(args).toMatchObject({ kind: 'firmware', boardTarget: 'ModBee Node UIO', fqbn: board.platform, count: 3 })
      expect(args.manifest).toMatchObject({
        kind: 'firmware',
        board: 'ModBee Node UIO',
        fqbn: board.platform,
        programMd5: args.md5,
        editorVersion: '4.3.2',
        // An ESP32 board builds in RTOS mode unless the project turns it off.
        rtosMode: true,
      })
      expect(events.some((e) => e.stage === 'build-output' && e.message.includes(kept.folder))).toBe(true)
    })

    it.each<[string, { keep: boolean } | undefined]>([
      ['absent', undefined],
      ['off', { keep: false }],
    ])('keeps nothing when the setting is %s', async (_label, buildOutput) => {
      const keepBuildOutput = jest.fn()
      const port = makePort({ keepBuildOutput })
      const { emit } = captureEvents()
      await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: board,
          ...(buildOutput ? { buildOutput } : {}),
        }),
        port,
        emit,
      )
      expect(keepBuildOutput).not.toHaveBeenCalled()
    })

    it('keeps the bundle of a Runtime v4 build, compile only or not', async () => {
      const keepBuildOutput = jest.fn().mockResolvedValue(kept)
      const port = makePort({ keepBuildOutput })
      const { emit } = captureEvents()
      await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          isRuntimeV4: true,
          boardRuntime: 'openplc-compiler',
          compileOnly: true,
          buildOutput: { keep: true },
        }),
        port,
        emit,
      )
      expect(keepBuildOutput).toHaveBeenCalledTimes(1)
      expect(keepBuildOutput.mock.calls[0][0]).toMatchObject({ kind: 'runtime-v4', count: 10 })
    })

    it('only warns when the copy cannot be made', async () => {
      const keepBuildOutput = jest
        .fn()
        .mockResolvedValue({ files: [], errors: [{ message: 'disk full', line: 0, column: 0 }] })
      const port = makePort({ keepBuildOutput })
      const { events, emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: board,
          buildOutput: { keep: true },
        }),
        port,
        emit,
      )
      expect(result.success).toBe(true)
      const line = events.find((e) => e.stage === 'build-output')
      expect(line).toMatchObject({ level: 'warning' })
      expect(line?.message).toContain('disk full')
    })
  })

  describe('PLC data in external memory (target.plcDataMemory)', () => {
    const node = {
      platform: 'esp32:esp32:esp32s3:PSRAM=enabled',
      core: 'esp32:esp32',
      compiler: 'arduino-cli',
      cxx_flags: ['-DBOARD_FLAG=1'],
    }
    const DEFINE = '-DSTRUCPP_PLC_DATA_BLOCK=1'

    it('compiles with the PLC data block and its define in every file', async () => {
      const port = makePort()
      const { emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: { ...node, plcDataMemory: 'external' },
        }),
        port,
        emit,
      )
      expect(result.success).toBe(true)
      expect(mockedStrucpp.mock.calls[0]?.[0].plcDataBlock).toBe(true)
      const entry = jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)?.[0]
      expect(entry?.c_flags).toContain(DEFINE)
      expect(entry?.cxx_flags).toEqual(expect.arrayContaining(['-DBOARD_FLAG=1', DEFINE]))
      // The editor's port builds its flags from the board plus extraFlags.
      expect(port.compileArduino.mock.calls[0]?.[0].extraFlags).toContain(DEFINE)
    })

    it.each<[string, 'static' | undefined]>([
      ['absent', undefined],
      ['"static"', 'static'],
    ])('leaves the build as it was when plcDataMemory is %s', async (_label, plcDataMemory) => {
      const port = makePort()
      const { emit } = captureEvents()
      await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: { ...node, ...(plcDataMemory ? { plcDataMemory } : {}) },
        }),
        port,
        emit,
      )
      expect(mockedStrucpp.mock.calls[0]?.[0]).not.toHaveProperty('plcDataBlock')
      const entry = jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)?.[0]
      expect(entry?.c_flags ?? []).not.toContain(DEFINE)
      expect(entry?.cxx_flags).toEqual(['-DBOARD_FLAG=1'])
      expect(port.compileArduino.mock.calls[0]?.[0].extraFlags ?? []).not.toContain(DEFINE)
    })

    it('refuses it on a target that is not an arduino-cli board', async () => {
      const port = makePort()
      const { events, emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({ boardEntry: { ...node, plcDataMemory: 'external' } }),
        port,
        emit,
      )
      expect(result.success).toBe(false)
      expect(mockedStrucpp).not.toHaveBeenCalled()
      expect(events.map((e) => e.message).join('\n')).toContain('only arduino-cli boards support')
    })
  })

  describe('a firmware too big for the board in RTOS mode', () => {
    const board = {
      platform: 'STMicroelectronics:stm32:GenF4:pnum=BLACKPILL_F401CC',
      core: 'STMicroelectronics:stm32',
      compiler: 'arduino-cli',
    }
    const oneTask = [{ name: 'MainTask', triggering: 'Cyclic' as const, interval: 'T#10ms', priority: 0 }]

    function overflowingPort() {
      const port = makePort()
      port.compileArduino
        .mockResolvedValueOnce({
          ok: false,
          errors: [{ message: "region `FLASH' overflowed by 2380 bytes", line: 0, column: 0, severity: 'error' }],
        })
        .mockResolvedValueOnce({ ok: true, binary: new Uint8Array([1]) })
      return port
    }

    it('builds the single loop instead when RTOS mode was only the default', async () => {
      const port = overflowingPort()
      const { events, emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: board,
          vendorScreenData: {},
          projectData: projectWith(oneTask, []),
        }),
        port,
        emit,
      )
      expect(result.success).toBe(true)
      expect(port.compileArduino).toHaveBeenCalledTimes(2)
      expect(port.compileArduino.mock.calls[0]?.[0].files).toHaveProperty(['src/rtos_config.h'])
      expect(port.compileArduino.mock.calls[1]?.[0].files).not.toHaveProperty(['src/rtos_config.h'])
      expect(events.some((event) => event.level === 'warning' && /does not fit/.test(event.message))).toBe(true)
    })

    it('fails, rather than building the single loop, when a task is set to a core', async () => {
      const port = overflowingPort()
      const { emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: { platform: 'esp32:esp32:esp32s3', core: 'esp32:esp32', compiler: 'arduino-cli' },
          vendorScreenData: {},
          projectData: projectWith([{ ...oneTask[0], core: 1 }], []),
        }),
        port,
        emit,
      )
      expect(result.success).toBe(false)
      expect(port.compileArduino).toHaveBeenCalledTimes(1)
    })

    it('fails when RTOS mode was chosen', async () => {
      const port = overflowingPort()
      const { emit } = captureEvents()
      const result = await runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: board,
          vendorScreenData: { rtos: { enabled: true } },
          projectData: projectWith(oneTask, []),
        }),
        port,
        emit,
      )
      expect(result.success).toBe(false)
      expect(port.compileArduino).toHaveBeenCalledTimes(1)
    })

    const buildOnDefault = (port: jest.Mocked<CompilerPlatformPort>, emit: (e: PipelineProgressEvent) => void) =>
      runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: board,
          vendorScreenData: {},
          projectData: projectWith(oneTask, []),
        }),
        port,
        emit,
      )

    it('does not retry a failure in the project’s own C/C++ code', async () => {
      const port = makePort()
      port.compileArduino.mockResolvedValueOnce({
        ok: false,
        errors: [
          {
            message:
              "Compilation failed with code 1\n/tmp/p/build/src/c_blocks_code.cpp:12:5: error: 'foo' was not declared in this scope",
            line: 0,
            column: 0,
            severity: 'error',
          },
        ],
      })
      const { emit } = captureEvents()
      const result = await buildOnDefault(port, emit)
      expect(result.success).toBe(false)
      expect(port.compileArduino).toHaveBeenCalledTimes(1)
    })

    it('builds the single loop when the RTOS build fails outside the project’s code, errors as warnings', async () => {
      const port = makePort()
      port.compileArduino
        .mockImplementationOnce(async (_args, log) => {
          log('Arduino compile failed: plc_os.cpp:40:1: error: expected declaration', 'error')
          return {
            ok: false,
            errors: [
              {
                message: '/tmp/p/build/examples/Baremetal/plc_os.cpp:40:1: error: expected declaration',
                line: 0,
                column: 0,
                severity: 'error',
              },
            ],
          }
        })
        .mockResolvedValueOnce({ ok: true, binary: new Uint8Array([1]) })
      const { events, emit } = captureEvents()
      const result = await buildOnDefault(port, emit)
      expect(result.success).toBe(true)
      expect(port.compileArduino).toHaveBeenCalledTimes(2)
      expect(events.some((event) => /failed outside this project's own code/.test(event.message))).toBe(true)
      // The attempt's error, shown, but not as a failure.
      expect(events.find((event) => /expected declaration/.test(event.message))?.level).toBe('warning')
      expect(events.some((event) => event.level === 'error')).toBe(false)
    })

    it('shows the attempt’s errors as errors when it is not retried', async () => {
      const port = makePort()
      port.compileArduino.mockImplementationOnce(async (_args, log) => {
        log("c_blocks_code.cpp:3:1: error: 'x' does not name a type", 'error')
        return {
          ok: false,
          errors: [
            {
              message: "c_blocks_code.cpp:3:1: error: 'x' does not name a type",
              line: 0,
              column: 0,
              severity: 'error',
            },
          ],
        }
      })
      const { events, emit } = captureEvents()
      await buildOnDefault(port, emit)
      expect(events.some((event) => event.level === 'error' && /does not name a type/.test(event.message))).toBe(true)
    })

    it('sees the linker’s verdict as the output streams, not a source line quoting it', async () => {
      const port = makePort()
      port.compileArduino
        .mockImplementationOnce(async (_args, log) => {
          log("arm-none-eabi/bin/ld: region `RAM' overflowed by 312 bytes", 'info')
          return {
            ok: false,
            errors: [{ message: 'collect2: error: ld returned 1 exit status', line: 0, column: 0, severity: 'error' }],
          }
        })
        .mockResolvedValueOnce({ ok: true, binary: new Uint8Array([1]) })
      const { events, emit } = captureEvents()
      await buildOnDefault(port, emit)
      expect(events.some((event) => /does not fit in this board's memory/.test(event.message))).toBe(true)
    })
  })

  describe('RTOS mode’s tasks and the RAM a build leaves free', () => {
    const f401 = {
      platform: 'STMicroelectronics:stm32:GenF4:pnum=BLACKPILL_F401CC',
      core: 'STMicroelectronics:stm32',
      compiler: 'arduino-cli',
    }
    const twoTasks = [
      { name: 'FAST', triggering: 'Cyclic' as const, interval: 'T#10ms', priority: 0 },
      { name: 'SLOW', triggering: 'Cyclic' as const, interval: 'T#100ms', priority: 1 },
    ]
    const leaving = (bytes: number) => async (_args: unknown, log: (m: string, l: 'info') => void) => {
      log(
        `Global variables use 14000 bytes (21%) of dynamic memory, leaving ${bytes} bytes for local variables.`,
        'info',
      )
      return { ok: true as const, binary: new Uint8Array([1]) }
    }
    const build = (port: jest.Mocked<CompilerPlatformPort>, emit: (e: PipelineProgressEvent) => void, rtos = {}) =>
      runCompilePipeline(
        makeArgs({
          isSimulator: false,
          boardRuntime: 'arduino-cli',
          compileOnly: true,
          boardEntry: f401,
          vendorScreenData: rtos,
          projectData: projectWith(twoTasks, []),
          firmwareSkeleton: PLATFORM_THREADS_SKELETON,
        }),
        port,
        emit,
      )

    it('builds the single loop on the default when the task stacks will not fit', async () => {
      const port = makePort()
      port.compileArduino.mockImplementationOnce(leaving(40_000)).mockResolvedValueOnce({ ok: true })
      const { events, emit } = captureEvents()
      const result = await build(port, emit)
      expect(result.success).toBe(true)
      expect(port.compileArduino).toHaveBeenCalledTimes(2)
      expect(port.compileArduino.mock.calls[1]?.[0].files).not.toHaveProperty(['src/rtos_config.h'])
      expect(events.some((event) => /need about \d+ KB of RAM/.test(event.message))).toBe(true)
    })

    it('keeps RTOS mode, and warns, when it was chosen', async () => {
      const port = makePort()
      port.compileArduino.mockImplementationOnce(leaving(40_000))
      const { events, emit } = captureEvents()
      const result = await build(port, emit, { rtos: { enabled: true } })
      expect(result.success).toBe(true)
      expect(port.compileArduino).toHaveBeenCalledTimes(1)
      expect(
        events.some((event) => event.level === 'warning' && /may stop at start-up in ERROR/.test(event.message)),
      ).toBe(true)
    })

    it('keeps RTOS mode when they fit', async () => {
      const port = makePort()
      port.compileArduino.mockImplementationOnce(leaving(100_000))
      const { emit } = captureEvents()
      await build(port, emit)
      expect(port.compileArduino).toHaveBeenCalledTimes(1)
      expect(port.compileArduino.mock.calls[0]?.[0].files).toHaveProperty(['src/rtos_config.h'])
    })
  })

  it('tells the firmware which task owns each run of the debug table, leaving the globals out', async () => {
    mockedStrucpp.mockReturnValue({
      success: true,
      files: [
        {
          name: 'debug-map.json',
          content: JSON.stringify({
            leaves: [
              { arrayIdx: 0, elemIdx: 0, path: 'FAST_INST.COUNT' },
              { arrayIdx: 0, elemIdx: 1, path: 'FAST_INST.LIMIT' },
              { arrayIdx: 0, elemIdx: 2, path: 'SLOW_INST.TOTAL' },
              { arrayIdx: 0, elemIdx: 3, path: 'MOTOR_ON' },
              { arrayIdx: 0, elemIdx: 4, path: 'LINE.SPEED' },
            ],
          }),
        },
      ],
      errors: [],
      warnings: [],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: null,
      retainBlobSize: null,
    })
    const port = makePort()
    const { emit } = captureEvents()
    const projectData = projectWith(
      [
        { name: 'FAST', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 },
        { name: 'SLOW', triggering: 'Cyclic', interval: 'T#100ms', priority: 1 },
      ],
      [
        { name: 'FAST_INST', task: 'FAST', program: 'Fast' },
        { name: 'SLOW_INST', task: 'SLOW', program: 'Slow' },
        // An instance named like a global structure must not claim its fields.
        { name: 'LINE', task: 'SLOW', program: 'Slow' },
      ] as never,
    )
    const global = (name: string) => ({
      name,
      type: { definition: 'base-type' as const, value: 'bool' as const },
      location: '',
      documentation: '',
    })
    projectData.configuration.resource.globalVariables = [global('MOTOR_ON'), global('LINE')]
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: esp32Entry,
        vendorScreenData: {},
        projectData,
        firmwareSkeleton: {
          'examples/Baremetal/Baremetal.ino': '// sketch',
          'src/iec_global.hpp': '// global\n',
          'src/iec_std_lib.hpp': '// std\n',
        },
      }),
      port,
      emit,
    )
    const header = String(port.compileArduino.mock.calls[0]?.[0].files['src/rtos_config.h'])
    expect(header).toContain('{ 0, 0, 1, "FAST" }')
    expect(header).toContain('{ 0, 2, 2, "SLOW" }')
    expect(header).not.toContain('{ 0, 3,')
    expect(header).not.toContain('{ 0, 4,')
  })

  it('builds the single loop on a Blue Pill, too small for RTOS mode, without a word about it', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: {
          platform: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8',
          core: 'STMicroelectronics:stm32',
          compiler: 'arduino-cli',
        },
        vendorScreenData: {},
        projectData: projectWith(
          ['A', 'B'].map((name) => ({ name, triggering: 'Cyclic' as const, interval: 'T#10ms', priority: 0 })),
          [],
        ),
      }),
      port,
      emit,
    )
    expect(result.success).toBe(true)
    expect(port.compileArduino).toHaveBeenCalledTimes(1)
    expect(port.compileArduino.mock.calls[0]?.[0].files).not.toHaveProperty(['src/rtos_config.h'])
    expect(events.some((event) => /RTOS mode/.test(event.message))).toBe(false)
  })

  it('leaves the board name alone when the build is not in RTOS mode', async () => {
    const port = makePort()
    const { emit } = captureEvents()
    await runCompilePipeline(
      makeArgs({
        isSimulator: false,
        boardRuntime: 'arduino-cli',
        compileOnly: true,
        boardEntry: { platform: 'rp2040:rp2040:rpipico', core: 'rp2040:rp2040', compiler: 'arduino-cli' },
        vendorScreenData: { rtos: { enabled: false } },
        projectData: projectWith([{ name: 'MainTask', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 }], []),
      }),
      port,
      emit,
    )
    const compileArgs = port.compileArduino.mock.calls[0]?.[0]
    expect(compileArgs?.boardOptions).toBeUndefined()
    expect(jest.mocked(buildArduinoCliCompileArgs).mock.calls.at(-1)?.[0].platform).toBe('rp2040:rp2040:rpipico')
  })

  it('runs the tasks on one PLC thread on an STM32 with a STruC++ runtime that predates the hook', async () => {
    const { result, events, files } = await compileStm32()
    expect(result.success).toBe(true)
    const header = files?.['src/rtos_config.h']
    expect(header).toContain('#define OPENPLC_RTOS_FREERTOS_STM32 1')
    expect(header).not.toContain('STRUCPP_THREADED')
    expect(events.some((event) => /the 2 tasks on one PLC thread/.test(event.message))).toBe(true)
  })

  it('builds a two-task project threaded', async () => {
    const { result, files } = await compile(
      projectWith(
        [
          { name: 'MainTask', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 },
          { name: 'NET_TASK', triggering: 'Cyclic', interval: 'T#1ms', priority: 1 },
        ],
        [
          { name: 'MainInst', task: 'MainTask', program: 'main' },
          { name: 'NetInst', task: 'NET_TASK', program: 'net' },
        ],
      ),
    )
    expect(result.success).toBe(true)
    expect(files?.['src/rtos_config.h']).toContain('#define STRUCPP_THREADED 1')
    // Both runtime headers that read STRUCPP_THREADED see it first.
    for (const header of ['src/iec_global.hpp', 'src/iec_std_lib.hpp']) {
      const content = files?.[header]
      expect(typeof content === 'string' && content.startsWith('#include "rtos_config.h"')).toBe(true)
    }
  })

  const withLocatedArray = (): PLCProjectData => {
    const twoTasks = projectWith(
      [
        { name: 'MainTask', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 },
        { name: 'NET_TASK', triggering: 'Cyclic', interval: 'T#1ms', priority: 1 },
      ],
      [
        { name: 'MainInst', task: 'MainTask', program: 'main' },
        { name: 'NetInst', task: 'NET_TASK', program: 'net' },
      ],
    )
    const outputs: PLCProjectData['configuration']['resource']['globalVariables'][number] = {
      name: 'outputs',
      type: {
        definition: 'array',
        value: 'ARRAY[0..7] OF BOOL',
        data: { baseType: { definition: 'base-type', value: 'bool' }, dimensions: [{ dimension: '0..7' }] },
      },
      location: '%QX0.0',
      documentation: '',
    }
    const { configuration } = twoTasks
    return {
      ...twoTasks,
      configuration: { ...configuration, resource: { ...configuration.resource, globalVariables: [outputs] } },
      // A located address needs a producer; this server exposes the eight coils.
      servers: [
        {
          name: 'mb',
          protocol: 'modbus-tcp',
          modbusSlaveConfig: {
            enabled: true,
            networkInterface: '0.0.0.0',
            port: 502,
            transports: ['tcp'],
            bufferMapping: { coils: { qxBits: 8 } },
          },
        },
      ],
    }
  }

  it('runs the tasks on one PLC thread when a located global is an ARRAY and STruC++ has no global locks', async () => {
    const { result, events, files } = await compile(withLocatedArray())
    expect(result.success).toBe(true)
    expect(files?.['src/rtos_config.h']).not.toContain('STRUCPP_THREADED')
    expect(
      events.some((event) => /the 2 tasks on one PLC thread \(a located global of an ARRAY/.test(event.message)),
    ).toBe(true)
  })

  it('gives each task its thread with a located ARRAY global when STruC++ generates the global locks', async () => {
    mockedStrucpp.mockReturnValue({
      success: true,
      files: [
        { name: 'debug-map.json', content: '{}' },
        { name: 'generated.cpp', content: 'extern "C" int32_t strucpp_located_global_index(uint32_t k) { return 0; }' },
      ],
      errors: [],
      warnings: [],
      md5Hash: 'a'.repeat(32),
      splitterFallbackMessage: null,
      debugMapSummary: null,
      retainBlobSize: null,
    })
    const { result, events, files } = await compile(withLocatedArray())
    expect(result.success).toBe(true)
    expect(files?.['src/rtos_config.h']).toContain('#define STRUCPP_THREADED 1')
    expect(events.some((event) => /a thread for each of the 2 tasks/.test(event.message))).toBe(true)
  })

  it('refuses more tasks than the board has room for, when RTOS mode was chosen', async () => {
    const tasks = Array.from({ length: 9 }, (_, i) => ({
      name: `T${i}`,
      triggering: 'Cyclic' as const,
      interval: 'T#10ms',
      priority: i,
    }))
    const { result, events } = await compile(projectWith(tasks, []))
    expect(result.success).toBe(false)
    expect(events.some((event) => event.level === 'error' && /room for 8; the project has 9/.test(event.message))).toBe(
      true,
    )
  })
})

// ---------------------------------------------------------------------------
// HMI artefact of a Runtime v4 build
// ---------------------------------------------------------------------------

describe('runCompilePipeline — HMI', () => {
  const hmiSources = {
    screens: [{ name: 'Overview', source: 'FUNCTION_BLOCK Overview EXTENDS HmiScreen\nEND_FUNCTION_BLOCK\n' }],
    widgets: [],
    settings: hmiSettingsSchema.parse({}),
    plcVariables: [],
    projectNames: [],
  }
  const v4 = (overrides: Partial<RunCompilePipelineArgs> = {}) =>
    makeArgs({
      isSimulator: false,
      isRuntimeV4: true,
      boardRuntime: 'openplc-compiler',
      deviceContext: deviceContextFixture,
      ...overrides,
    })
  const runtime = (supportsHmi: boolean) =>
    jest.fn().mockResolvedValue({ ok: true, version: '4.3.2', supportsProjectSnapshot: true, supportsHmi })
  const uploaded = (port: jest.Mocked<CompilerPlatformPort>) =>
    jest.mocked(port.uploadRuntimeV4).mock.calls[0][0].bundle
  const written = (port: jest.Mocked<CompilerPlatformPort>) => {
    const materialize = port.materializeRuntimeV4Bundle
    if (!materialize) throw new Error('the test port must provide materializeRuntimeV4Bundle')
    return jest.mocked(materialize).mock.calls[0][0].bundle
  }

  beforeEach(() => {
    mockedComposeHmi.mockResolvedValue({
      ok: true,
      files: { 'hmi/manifest.json': '{"format": 2}\n', 'hmi/client/hmi.wasm': new Uint8Array([0, 97]) },
      tags: [],
      pages: [],
      warnings: [{ file: 'HMI', message: 'a warning' }],
    })
  })

  it('ships the built HMI in the bundle it writes and uploads', async () => {
    const port = makePort({
      checkRuntimeVersion: runtime(true),
      readHmiSources: jest.fn().mockResolvedValue({ x: 'y' }),
    })
    const { events, emit } = captureEvents()
    const headers = { 'strucpp_runtime/include/iec_types.hpp': '// types' }
    const result = await runCompilePipeline(v4({ hmi: hmiSources, strucppRuntimeHeaders: headers }), port, emit)

    expect(result.success).toBe(true)
    expect(written(port)['hmi/client/hmi.wasm']).toEqual(new Uint8Array([0, 97]))
    expect(uploaded(port)['hmi/manifest.json']).toBe('{"format": 2}\n')
    const input = mockedComposeHmi.mock.calls[0][0]
    expect(input.sources).toBe(hmiSources)
    expect(input.md5).toBe('a'.repeat(32))
    expect(input.hmiSources).toEqual({ x: 'y' })
    expect(input.runtimeHeaders).toEqual(headers)
    expect(events).toContainEqual(
      expect.objectContaining({ stage: 'hmi', level: 'warning', message: 'HMI: a warning' }),
    )
  })

  it('compiles the client module through compileWasmModule, never the build-folder compile', async () => {
    const port = makePort({ checkRuntimeVersion: runtime(true) })
    mockedComposeHmi.mockImplementationOnce(async (input) => {
      await input.compile({ files: {}, units: [] })
      return { ok: true, files: {}, tags: [], pages: [], warnings: [] }
    })
    await runCompilePipeline(v4({ hmi: hmiSources }), port, captureEvents().emit)
    expect(port.compileWasmModule).toHaveBeenCalledTimes(1)
    expect(port.compileToWasm).not.toHaveBeenCalled()
  })

  it('stops the build when the HMI does not build, before anything is written or uploaded', async () => {
    mockedComposeHmi.mockResolvedValueOnce({
      ok: false,
      errors: [{ file: 'Overview', line: 3, message: 'Undeclared variable' }],
      warnings: [],
    })
    const port = makePort({ checkRuntimeVersion: runtime(true) })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(v4({ hmi: hmiSources }), port, emit)

    expect(result.success).toBe(false)
    expect(port.materializeRuntimeV4Bundle).not.toHaveBeenCalled()
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events).toContainEqual(
      expect.objectContaining({ stage: 'hmi', level: 'error', message: 'Overview:3: Undeclared variable' }),
    )
  })

  it('refuses a project with screens for a runtime without HMI support, before building the HMI', async () => {
    const port = makePort({ checkRuntimeVersion: runtime(false) })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(v4({ hmi: hmiSources }), port, emit)

    expect(result.success).toBe(false)
    expect(mockedComposeHmi).not.toHaveBeenCalled()
    expect(port.materializeRuntimeV4Bundle).not.toHaveBeenCalled()
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
    expect(events.some((e) => /does not support them/.test(e.message))).toBe(true)
  })

  it('removes the device HMI when the project has no screens and the runtime supports HMI', async () => {
    const port = makePort({ checkRuntimeVersion: runtime(true) })
    const result = await runCompilePipeline(v4(), port, captureEvents().emit)

    expect(result.success).toBe(true)
    expect(mockedComposeHmi).not.toHaveBeenCalled()
    expect(uploaded(port)['hmi/manifest.json']).toBe('{"format": 2, "remove": true}\n')
  })

  it('sends no hmi/ to a runtime without HMI support when the project has no screens', async () => {
    const port = makePort({ checkRuntimeVersion: runtime(false) })
    const result = await runCompilePipeline(v4(), port, captureEvents().emit)

    expect(result.success).toBe(true)
    expect(Object.keys(uploaded(port)).some((path) => path.startsWith('hmi/'))).toBe(false)
  })

  it('builds the HMI in a compile-only build with no device, so it is checked before any upload', async () => {
    const port = makePort()
    const result = await runCompilePipeline(
      v4({ hmi: hmiSources, compileOnly: true, deviceContext: undefined }),
      port,
      captureEvents().emit,
    )
    expect(result.success).toBe(true)
    expect(mockedComposeHmi).toHaveBeenCalledTimes(1)
    expect(written(port)['hmi/manifest.json']).toBe('{"format": 2}\n')
  })

  it('leaves the HMI out of a simulator build', async () => {
    const port = makePort()
    await runCompilePipeline(makeArgs({ hmi: hmiSources }), port, captureEvents().emit)
    expect(mockedComposeHmi).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// HMI screens on a firmware target: the board must declare a local panel
// ---------------------------------------------------------------------------

describe('runCompilePipeline — HMI on a firmware board', () => {
  const hmiSources = {
    screens: [{ name: 'Overview', source: 'FUNCTION_BLOCK Overview EXTENDS HmiScreen\nEND_FUNCTION_BLOCK\n' }],
    widgets: [],
    settings: hmiSettingsSchema.parse({}),
    plcVariables: [],
    projectNames: [],
  }
  const PANEL = { width: 800, height: 480, density: 1, touch: true, colorFormat: 'rgb565' } as const
  const NO_PANEL = 'The board "Panel Board" has no display, so it cannot run the project\'s HMI screens.'
  const board = (overrides: Partial<RunCompilePipelineArgs> = {}, withPanel = false) =>
    makeArgs({
      isSimulator: false,
      boardRuntime: 'arduino-cli',
      boardTarget: 'Panel Board',
      boardEntry: {
        platform: 'arduino:avr:mega',
        core: 'arduino:avr',
        define: ['__AVR_ATmega2560__'],
        compiler: 'arduino-cli',
        ...(withPanel ? { capabilities: { hmi: PANEL } } : {}),
      },
      compileOnly: true,
      ...overrides,
    })

  const HMI_FILES = {
    'src/hmi_baremetal.c': '// host',
    'src/hmi_config.h': '#define HMI_STATIC_MEMORY 1\n',
    'HMI-FONTS-LICENSE.txt': 'SIL OPEN FONT LICENSE',
  }
  beforeEach(() => {
    mockedComposeHmiFirmware.mockReset()
    mockedComposeHmiFirmware.mockImplementation((input) =>
      Promise.resolve({
        ok: true,
        files: HMI_FILES,
        defines: input.testReadout ? '\n#define HMI_TEST_READOUT 1\n' : '',
        tags: [],
        warnings: [{ file: 'HMI', message: 'a warning' }],
      }),
    )
  })
  const arduinoFiles = (port: jest.Mocked<CompilerPlatformPort>): Record<string, BundleFile> =>
    jest.mocked(port.compileArduino).mock.calls[0][0].files

  it('adds the HMI to the firmware of a board with a panel when the project has screens', async () => {
    const port = makePort({ readHmiSources: jest.fn().mockResolvedValue({ x: 'y' }) })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(board({ hmi: hmiSources }, true), port, emit)

    expect(result.success).toBe(true)
    const files = arduinoFiles(port)
    expect(files['src/hmi_baremetal.c']).toBe('// host')
    expect(files['HMI-FONTS-LICENSE.txt']).toBe('SIL OPEN FONT LICENSE')
    expect(files['src/defines.h']).not.toContain('HMI_TEST_READOUT')
    const input = mockedComposeHmiFirmware.mock.calls[0][0]
    expect(input.sources).toBe(hmiSources)
    expect(input.panel).toMatchObject({ ...PANEL, displayListBytes: 16384, bandBytes: 20480 })
    expect(input.hmiSources).toEqual({ x: 'y' })
    expect(input.testReadout).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({ stage: 'hmi', level: 'warning', message: 'HMI: a warning' }),
    )
  })

  it('adds nothing HMI to a board with a panel when the project has no screens', async () => {
    const port = makePort()
    const result = await runCompilePipeline(board({}, true), port, captureEvents().emit)

    expect(result.success).toBe(true)
    expect(mockedComposeHmiFirmware).not.toHaveBeenCalled()
    expect(Object.keys(arduinoFiles(port)).filter((path) => /hmi/i.test(path))).toEqual([])
  })

  it('defines the test readout only for a build that asks for it', async () => {
    const port = makePort()
    const result = await runCompilePipeline(board({ hmi: hmiSources, hmiTestReadout: true }, true), port, () => {})

    expect(result.success).toBe(true)
    expect(mockedComposeHmiFirmware.mock.calls[0][0].testReadout).toBe(true)
    expect(arduinoFiles(port)['src/defines.h']).toContain('#define HMI_TEST_READOUT 1')
  })

  it('stops when the HMI cannot be built', async () => {
    mockedComposeHmiFirmware.mockResolvedValueOnce({
      ok: false,
      errors: [{ file: 'Overview', message: 'bad screen', line: 3 }],
      warnings: [],
    })
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(board({ hmi: hmiSources }, true), port, emit)

    expect(result.success).toBe(false)
    expect(port.compileArduino).not.toHaveBeenCalled()
    expect(events).toContainEqual(
      expect.objectContaining({ stage: 'hmi', level: 'error', message: 'Overview:3: bad screen' }),
    )
  })

  it('says the HMI does not fit when the firmware with screens overflows static RAM', async () => {
    const port = makePort({
      compileArduino: jest.fn().mockImplementation((_args, log: (m: string, l: 'error') => void) => {
        log("ld: region `dram0_0_seg' overflowed by 74112 bytes", 'error')
        return Promise.resolve({ ok: false, errors: [] })
      }),
    })
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(board({ hmi: hmiSources }, true), port, emit)

    expect(result.success).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message:
          "The HMI does not fit in this board's RAM (74112 bytes over). Use fewer or simpler screens, or a board with more memory.",
      }),
    )
  })

  it('keeps the plain failure for a RAM overflow without screens', async () => {
    const port = makePort({
      compileArduino: jest.fn().mockImplementation((_args, log: (m: string, l: 'error') => void) => {
        log("ld: region `dram0_0_seg' overflowed by 74112 bytes", 'error')
        return Promise.resolve({ ok: false, errors: [] })
      }),
    })
    const { events, emit } = captureEvents()
    await runCompilePipeline(board({}, true), port, emit)

    expect(events.some((e) => e.message.includes('The HMI does not fit'))).toBe(false)
  })

  it('refuses screens for a board without a panel before anything is compiled', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(board({ hmi: hmiSources }), port, emit)

    expect(result.success).toBe(false)
    expect(port.transpileToSt).not.toHaveBeenCalled()
    expect(mockedStrucpp).not.toHaveBeenCalled()
    expect(port.compileArduino).not.toHaveBeenCalled()
    expect(events).toContainEqual(
      expect.objectContaining({
        stage: 'validate',
        level: 'error',
        message: `${NO_PANEL} Remove the screens or choose a board with a panel.`,
      }),
    )
  })

  it('refuses screens for Runtime v3, which has no panel either', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(
      board({ hmi: hmiSources, isRuntimeV3: true, boardRuntime: 'openplc-compiler' }),
      port,
      emit,
    )
    expect(result.success).toBe(false)
    expect(port.transpileToSt).not.toHaveBeenCalled()
    expect(events.some((e) => e.message.startsWith(NO_PANEL))).toBe(true)
  })

  it('lets screens through the gate on a board that declares a panel', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(board({ hmi: hmiSources }, true), port, emit)

    expect(result.success).toBe(true)
    expect(port.transpileToSt).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.message.startsWith(NO_PANEL))).toBe(false)
  })

  it('builds a project without screens for a board without a panel', async () => {
    const port = makePort()
    const { events, emit } = captureEvents()
    const result = await runCompilePipeline(board(), port, emit)

    expect(result.success).toBe(true)
    expect(events.some((e) => e.message.startsWith(NO_PANEL))).toBe(false)
  })

  it('does not apply to the simulator, which leaves the HMI out of its build', async () => {
    const port = makePort()
    const result = await runCompilePipeline(makeArgs({ hmi: hmiSources }), port, captureEvents().emit)
    expect(result.success).toBe(true)
  })
})
