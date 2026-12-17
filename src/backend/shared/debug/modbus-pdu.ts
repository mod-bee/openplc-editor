/**
 * Modbus PDU builder/parser — pure helpers for the OpenPLC v4 debug
 * wire protocol.  Builds and parses Modbus PDUs (no TCP header, no
 * CRC) used over every transport (WebSocket on real runtimes,
 * RTU/serial for the simulator, WebRTC data channel on the web edition).
 *
 * Canonical, byte-identical on openplc-editor + openplc-web — the
 * only difference between platforms is the transport that carries
 * the bytes, not the bytes themselves.  Editor's
 * `WebSocketDebugClient` and web's `ModbusDataChannelTransport` both
 * route through these functions.
 *
 * PDU layouts (Phase 4 / strucpp wire — every address is `arr:u8 +
 * elem:u16 BE`, three bytes total.  The runtime uses the same packing
 * editor's `WebSocketDebugClient` has emitted since the strucpp
 * migration; web's older two-byte packing was MatIEC residue and is
 * gone here.  Callers pass `packed = (arr << 16) | elem` and the
 * builders split the bytes themselves):
 *
 *   getMd5 request:   [FC=0x45] [0xDE 0xAD] [0x00 0x00]
 *   getMd5 response:  [FC=0x45] [status] [MD5 UTF-8 chars...] [endian-sentinel: U16 native]
 *
 *   getList request:   [FC=0x44] [numIndexes: U16BE] [arr0:U8 elem0:U16BE] [arr1:U8 elem1:U16BE] ...
 *   getList response:  [FC=0x44] [status] [lastIndex: U16BE] [tick: U32BE] [size: U16BE] [data...]
 *
 *   plcSetState request:  [FC=0x4b] [state: U8]   (0 = STOP, 1 = RUN)
 *   plcSetState response: [FC=0x4b] [status] [plcState: U8] [switchPosition: U8]
 *
 *   writeLicense request:  [FC=0x49] [len: U16BE] [blob...]
 *   writeLicense response: [FC=0x49] [status]
 *
 *   readLicense request:   [FC=0x4a]
 *   readLicense response:  [FC=0x4a] [status] [len: U16BE] [blob...]   (SUCCESS)
 *                          [FC=0x4a] [status]                          (otherwise)
 *
 *   provisionBoardId request:  [FC=0x4e] [board id: 16 bytes]
 *   provisionBoardId response: [FC=0x4e] [status]
 *
 * The license `len` is BIG-ENDIAN like every other length on this wire, while
 * the blob it frames is little-endian content (see license-blob.ts). The two
 * conventions coexist by design: the framing is Modbus, the payload is a C
 * struct.
 *
 *   set request:   [FC=0x42] [arr: U8] [elem: U16BE] [force: U8] [dataLen: U16BE] [value...]
 *   set response:  [FC=0x42] [status]
 *
 *   getText request:  [FC=0x65] [arr: U8] [elem: U16BE] [offset: U16BE] [max: U16BE]
 *   getText response: [FC=0x65] [status] [tag] [flags] [cap: U16BE] [len: U16BE] [offset: U16BE]
 *                     [count: U16BE] [tick: U32BE] [data: count units]   (STRING bytes, WSTRING LE units)
 *
 * The MD5 response's trailing 2 bytes are an endianness sentinel —
 * the runtime stores the literal value 0xDEAD through a native
 * `uint16_t*`, so the bytes on the wire reveal target byte order:
 *
 *     LE target → trailer = [0xAD, 0xDE]
 *     BE target → trailer = [0xDE, 0xAD]
 *
 * Stripping the trailer before decoding the MD5 string is mandatory:
 * 0xAD / 0xDE are invalid UTF-8 standalone bytes, so a naive
 * `TextDecoder.decode(...)` over the whole tail produces two
 * U+FFFD replacement characters appended to the hex string and the
 * subsequent equality test against the cached MD5 fails.
 */

import { detectTargetEndian, type TargetEndian } from '../../../frontend/utils/endian'
import type { RtosServiceStats, RtosStats, RtosTaskStats } from '../../../middleware/shared/ports/types'
import { ModbusDebugResponse, ModbusFunctionCode, PlcRuntimeState } from '../simulator/types'
import type {
  DebugAnchorResult,
  DebugBoardIdProvisionResult,
  DebugDeviceIdResult,
  DebugLicenseReadResult,
  DebugLicenseWriteResult,
  DebugSetResult,
  DebugStatusResult,
  DebugTaskStatsResult,
  DebugTextChunkResult,
  DebugTransportResult,
  DebugVersionResult,
  DeviceIdSource,
  DeviceIdSourceKind,
  Md5ProbeResult,
  PlcControlResult,
  PlcDataHealth,
  RetainHealth,
  RuntimeFault,
} from './types'

// ---------------------------------------------------------------------------
// Uint8Array helpers — host-endian-agnostic, no typed-array views on wire data.
// ---------------------------------------------------------------------------

function alloc(size: number): Uint8Array {
  return new Uint8Array(size)
}

function writeU8(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value
}

function writeU16BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 8) & 0xff
  buf[offset + 1] = value & 0xff
}

function readU8(buf: Uint8Array, offset: number): number {
  return buf[offset]
}

function readU16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1]
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
}

// ---------------------------------------------------------------------------
// Status code helper
// ---------------------------------------------------------------------------

const MODBUS_EXCEPTION_SLAVE_FAILURE = 0x04
const MODBUS_EXCEPTION_SLAVE_BUSY = 0x06

/**
 * A board in RTOS mode refuses a debugger write with "slave device busy" while
 * the task owning the variable is stalled mid-scan (typically a block waiting on
 * the network). Nothing was written, and the request can be repeated.
 */
export const DEBUG_BUSY_ERROR = 'The PLC is busy: a scan is taking longer than its period. Try again.'

export function isBusyException(functionCode: number, exceptionCode: number): boolean {
  return functionCode >= 0x80 && exceptionCode === MODBUS_EXCEPTION_SLAVE_BUSY
}

// Firmware that runs out of frame answers GET_LIST with this exception; callers treat it as out of memory.
export function isGetListOverflowException(functionCode: number, exceptionCode: number): boolean {
  return (
    functionCode === (ModbusFunctionCode.DEBUG_GET_LIST as number) + 0x80 &&
    exceptionCode === MODBUS_EXCEPTION_SLAVE_FAILURE
  )
}

function statusError(code: number): string {
  if (code === ModbusDebugResponse.ERROR_OUT_OF_BOUNDS) return 'ERROR_OUT_OF_BOUNDS'
  if (code === ModbusDebugResponse.ERROR_OUT_OF_MEMORY) return 'ERROR_OUT_OF_MEMORY'
  // A CONSTANT is refused by the target, not by us: it is emitted as a `const`
  // C++ member and the debug table reaches it through a cast that strips the
  // qualifier, so the runtime's own gate is what holds — which is what keeps an
  // OPC-UA client or an older editor from writing through to it. Decoded here
  // so the user reads the reason instead of "Unknown error code: 0x87".
  if (code === ModbusDebugResponse.READ_ONLY) {
    return 'This variable is declared CONSTANT and cannot be written or forced'
  }
  if (code === ModbusDebugResponse.REFUSED_RUNNING) {
    return 'Refused: the PLC is running. A cold restart discards the retained values, so stop the PLC first'
  }
  return `Unknown error code: 0x${code.toString(16)}`
}

// ---------------------------------------------------------------------------
// Build requests
// ---------------------------------------------------------------------------

export function buildGetMd5Request(): Uint8Array {
  const buf = alloc(5)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_MD5)
  writeU16BE(buf, 1, 0xdead) // endianness check (echoed-back-style; the runtime ignores this)
  writeU16BE(buf, 3, 0x0000) // padding
  return buf
}

/**
 * `indexes` carry packed DebugAddr (`(arr << 16) | elem`) — what
 * `frontend/utils/debug-parser.ts:packDebugAddr` produces from the
 * strucpp debug-map.  Wire layout is 3 bytes per address.
 */
export function buildGetListRequest(indexes: number[]): Uint8Array {
  const buf = alloc(3 + 3 * indexes.length)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_LIST)
  writeU16BE(buf, 1, indexes.length)
  for (let i = 0; i < indexes.length; i++) {
    const arr = (indexes[i] >>> 16) & 0xff
    const elem = indexes[i] & 0xffff
    writeU8(buf, 3 + i * 3, arr)
    writeU16BE(buf, 3 + i * 3 + 1, elem)
  }
  return buf
}

/**
 * `index` is packed DebugAddr (`(arr << 16) | elem`).  Wire layout:
 * [FC=0x42, arr:U8, elem:U16BE, force:U8, len:U16BE, value...].
 */
export function buildSetVariableRequest(index: number, force: boolean, valueBuffer?: Uint8Array): Uint8Array {
  const dataLength = force && valueBuffer ? valueBuffer.length : 1
  const buf = alloc(7 + dataLength)
  const arr = (index >>> 16) & 0xff
  const elem = index & 0xffff
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_SET)
  writeU8(buf, 1, arr)
  writeU16BE(buf, 2, elem)
  writeU8(buf, 4, force ? 1 : 0)
  writeU16BE(buf, 5, dataLength)
  if (force && valueBuffer) {
    buf.set(valueBuffer, 7)
  } else {
    writeU8(buf, 7, 0)
  }
  return buf
}

/**
 * FC 0x65: up to `max` code units of a STRING / WSTRING leaf from code unit
 * `offset`. The target clamps `max` to its frame. `index` is packed DebugAddr.
 */
export function buildGetTextRequest(index: number, offset: number, max: number): Uint8Array {
  const buf = alloc(8)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_TEXT)
  writeU8(buf, 1, (index >>> 16) & 0xff)
  writeU16BE(buf, 2, index & 0xffff)
  writeU16BE(buf, 4, offset)
  writeU16BE(buf, 6, max)
  return buf
}

// Always-on debugger extras. Each is a bare [FC] PDU — no payload — mirroring
// the firmware's `mb_rtu_frame_len` entry of 4 (id + FC + 2 CRC bytes).

export function buildGetStatusRequest(): Uint8Array {
  const buf = alloc(1)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_STATUS)
  return buf
}

export function buildGetVersionRequest(): Uint8Array {
  const buf = alloc(1)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_VERSION)
  return buf
}

export function buildGetDeviceIdRequest(): Uint8Array {
  const buf = alloc(1)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_DEVICE_ID)
  return buf
}

/**
 * Build a write-license request (FC 0x49).
 * PDU: `[FC][len:U16BE][blob...]`.
 *
 * The `len` on the wire is BIG-ENDIAN (matches every other debug FC), even
 * though the blob *content* is little-endian (see license-blob.ts). Do not
 * confuse the two: `writeU16BE` is deliberate here.
 */
export function buildWriteLicenseRequest(blob: Uint8Array): Uint8Array {
  const buf = alloc(3 + blob.length)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_WRITE_LICENSE)
  writeU16BE(buf, 1, blob.length)
  buf.set(blob, 3)
  return buf
}

/** Length of a generated board ID (LIC_BOARD_ID_SIZE in license_board_id.h). */
export const BOARD_ID_BYTES = 16

/** Build a board-ID provisioning request (FC 0x4E): `[FC][id:16]`. */
export function buildProvisionBoardIdRequest(id: Uint8Array): Uint8Array {
  if (id.length !== BOARD_ID_BYTES) {
    throw new Error(`A board ID is ${BOARD_ID_BYTES} bytes, got ${id.length}`)
  }
  const buf = alloc(1 + BOARD_ID_BYTES)
  writeU8(buf, 0, ModbusFunctionCode.PROVISION_BOARD_ID)
  buf.set(id, 1)
  return buf
}

/** Build a read-license request (FC 0x4A). Bare `[FC]` PDU — no payload. */
export function buildReadLicenseRequest(): Uint8Array {
  const buf = alloc(1)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_READ_LICENSE)
  return buf
}

// ---------------------------------------------------------------------------
// Parse responses
// ---------------------------------------------------------------------------

/**
 * Parse a `getMd5` response into `{ md5, targetEndian }`.
 *
 * Layout: `[FC][status][md5 chars...][sentinel hi][sentinel lo]`.
 * The two trailing sentinel bytes MUST be stripped before the
 * middle is UTF-8 decoded — see the module docblock.  The same
 * bytes drive the target-endian classification via `detectTargetEndian`.
 *
 * Returns the MD5 lowercased and null-trimmed; trailing whitespace
 * is also stripped defensively (some pre-rc builds padded the string
 * with spaces).
 */
export function parseGetMd5Response(data: Uint8Array): Md5ProbeResult {
  if (data.length < 2) {
    throw new Error(`Invalid MD5 response: too short (${data.length} bytes)`)
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.DEBUG_GET_MD5) {
    throw new Error('Function code mismatch in MD5 response')
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    // The runtime's `respond_short` emits a 2-byte error frame (FC
    // + status) — no MD5 chars, no trailer.  Surface the status
    // verbatim without enforcing the success-path length floor.
    throw new Error(`MD5 request failed: ${statusError(status)}`)
  }

  // Success path: the runtime appends a 2-byte endianness sentinel
  // (0xDEAD via native `uint16_t*` store) after the MD5 chars.  Must
  // be present in any well-formed SUCCESS response.
  if (data.length < 4) {
    throw new Error(`Invalid MD5 response: success payload too short (${data.length} bytes)`)
  }

  // Endian sentinel: last 2 bytes.  Strip before decoding the MD5
  // text — see module docblock for why TextDecoder otherwise produces
  // two U+FFFD replacement chars and the equality test fails.
  const trailerHi = readU8(data, data.length - 2)
  const trailerLo = readU8(data, data.length - 1)
  const targetEndian: TargetEndian = detectTargetEndian(trailerHi, trailerLo)

  const md5Bytes = data.subarray(2, data.length - 2)
  const md5 = new TextDecoder('utf-8').decode(md5Bytes).replace(/\0+$/, '').trim()

  return { md5, targetEndian }
}

export function parseGetListResponse(data: Uint8Array): DebugTransportResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (isGetListOverflowException(fc, status)) {
    return { success: false, error: 'ERROR_OUT_OF_MEMORY' }
  }

  if (fc !== ModbusFunctionCode.DEBUG_GET_LIST) {
    return { success: false, error: 'Function code mismatch' }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, error: statusError(status) }
  }

  if (data.length < 10) {
    return { success: false, error: `Incomplete success response (${data.length} bytes, expected at least 10)` }
  }

  const lastIndex = readU16BE(data, 2)
  const tick = readU32BE(data, 4)
  const responseSize = readU16BE(data, 8)

  if (data.length < 10 + responseSize) {
    return {
      success: false,
      error: `Incomplete variable data (expected ${responseSize} bytes, got ${data.length - 10})`,
    }
  }

  return {
    success: true,
    tick,
    lastIndex,
    data: data.slice(10, 10 + responseSize),
  }
}

/** Bytes before the data in a successful FC 0x65 reply. */
export const DEBUG_TEXT_HEADER_BYTES = 16

/**
 * Length of an FC 0x65 reply PDU, for a medium with no length field (RTU), or
 * null until enough has arrived to tell. Every 0x65 reply, a refusal included,
 * carries the full header; anything else (a Modbus exception) is two bytes.
 */
export function getTextPduLength(pdu: Uint8Array, wide: boolean): number | null {
  if (pdu.length < 1) return null
  if (readU8(pdu, 0) !== (ModbusFunctionCode.DEBUG_GET_TEXT as number)) return 2
  if (pdu.length < DEBUG_TEXT_HEADER_BYTES) return null
  return DEBUG_TEXT_HEADER_BYTES + readU16BE(pdu, 10) * (wide ? 2 : 1)
}

export function parseGetTextResponse(data: Uint8Array): DebugTextChunkResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }
  const fc = readU8(data, 0)
  const status = readU8(data, 1)
  if (fc === (ModbusFunctionCode.DEBUG_GET_TEXT as number) + 0x80) {
    return {
      success: false,
      error: `The target does not support FC 0x65 (exception 0x${status.toString(16)})`,
      unsupported: true,
    }
  }
  if (fc !== (ModbusFunctionCode.DEBUG_GET_TEXT as number)) {
    return { success: false, error: 'Function code mismatch' }
  }
  if (status !== (ModbusDebugResponse.SUCCESS as number)) {
    if (status === (ModbusDebugResponse.ERROR_OUT_OF_BOUNDS as number)) {
      return { success: false, error: 'Not a STRING or WSTRING, or out of range', status }
    }
    if (status === 0x83) return { success: false, error: 'No program is loaded', status }
    return { success: false, error: statusError(status), status }
  }
  if (data.length < DEBUG_TEXT_HEADER_BYTES) {
    return { success: false, error: `Incomplete text response (${data.length} bytes, expected at least 16)` }
  }
  return {
    success: true,
    chunk: {
      tag: readU8(data, 2),
      forced: (readU8(data, 3) & 0x01) !== 0,
      cap: readU16BE(data, 4),
      len: readU16BE(data, 6),
      offset: readU16BE(data, 8),
      count: readU16BE(data, 10),
      tick: readU32BE(data, 12),
      data: data.slice(DEBUG_TEXT_HEADER_BYTES),
    },
  }
}

export function parseSetVariableResponse(data: Uint8Array): DebugSetResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (isBusyException(fc, status)) {
    return { success: false, error: DEBUG_BUSY_ERROR }
  }

  if (fc !== ModbusFunctionCode.DEBUG_SET) {
    return { success: false, error: 'Function code mismatch' }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, error: statusError(status) }
  }

  return { success: true }
}

/**
 * Parse a status response (FC 0x46).
 * Layout: `[FC][status][running:u8][tick:u32BE][uptime:u32BE][switch:u8]`
 * (12 PDU bytes; 11 on firmware predating the run/stop state machine).
 *
 * This is the ONE read path for run/stop state — `running` was always this
 * frame's first payload byte, so reporting the real state there rather than a
 * hardcoded 1 costs no extra round trip and needs no second function code. The
 * switch position is appended, which older parsers ignore and older firmware
 * simply omits.
 */
export function parseGetStatusResponse(data: Uint8Array): DebugStatusResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.DEBUG_GET_STATUS) {
    return { success: false, error: 'Function code mismatch' }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, error: statusError(status) }
  }

  if (data.length < 11) {
    return { success: false, error: `Incomplete status response (${data.length} bytes, expected 11)` }
  }

  const state = readU8(data, 2)
  return {
    success: true,
    // Only RUNNING runs: ERROR (2) is not running.
    running: state === 1,
    // Same byte, as the tri-state the run/stop machine actually has (STOPPED /
    // RUNNING / ERROR).
    plcState: state,
    tick: readU32BE(data, 3),
    uptimeMs: readU32BE(data, 7),
    // Appended by firmware carrying the run/stop state machine; absent on older
    // firmware, which callers read as "no switch gating".
    ...(data.length >= 12 ? { switchPosition: readU8(data, 11) } : {}),
    // Appended by firmware with the watchdogs and retain health.
    ...(data.length >= 20 ? { fault: decodeRuntimeFault(data, 12) } : {}),
    ...(data.length >= 25 ? { retain: decodeRetainHealth(data, 20) } : {}),
    // Appended only by firmware built with the PLC data block.
    ...(data.length >= 30 ? { plcData: decodePlcDataHealth(data, 25) } : {}),
  }
}

/** RUNTIME_FAULT_* codes (arduino_runtime_glue.h) by their machine names. */
export const RUNTIME_FAULT_KINDS: Readonly<Record<number, string>> = {
  0x00: 'none',
  0x01: 'setup',
  0x02: 'task-create',
  0x03: 'service-create',
  0x04: 'dispatcher-create',
  0x05: 'scheduler',
  0x10: 'task-stuck',
  0x11: 'dispatcher-stalled',
  0x12: 'first-scan-stuck',
  0x13: 'stop-timeout',
  0x14: 'task-ended',
  0x16: 'task-stuck-running',
}

/** RUNTIME_RETAIN_* codes by their machine names. */
export const RETAIN_HEALTH_KINDS: Readonly<Record<number, string>> = {
  0: 'none',
  1: 'ok',
  2: 'no-store',
  3: 'too-large',
  4: 'io-error',
  5: 'pending',
}

const RUNTIME_FAULT_NO_TASK = 0xff

/** `[code][task][safe_mode][count][detail:u32BE]` at `at`. */
export function decodeRuntimeFault(data: Uint8Array, at: number): RuntimeFault {
  const code = readU8(data, at)
  const task = readU8(data, at + 1)
  return {
    code,
    kind: RUNTIME_FAULT_KINDS[code] ?? `unknown-0x${code.toString(16)}`,
    ...(task !== RUNTIME_FAULT_NO_TASK && code !== 0 ? { task } : {}),
    safeMode: readU8(data, at + 2) !== 0,
    count: readU8(data, at + 3),
    detail: readU32BE(data, at + 4),
  }
}

/** `[code][bytes:u32BE]` at `at`. */
export function decodeRetainHealth(data: Uint8Array, at: number): RetainHealth {
  const code = readU8(data, at)
  return { code, kind: RETAIN_HEALTH_KINDS[code] ?? 'unknown', bytes: readU32BE(data, at + 1) }
}

/** RUNTIME_PLC_DATA_* codes by their machine names. */
export const PLC_DATA_KINDS: Readonly<Record<number, string>> = {
  1: 'internal',
  2: 'external',
  3: 'no-memory',
}

/** `[code][bytes:u32BE]` at `at`. */
export function decodePlcDataHealth(data: Uint8Array, at: number): PlcDataHealth {
  const code = readU8(data, at)
  return { code, kind: PLC_DATA_KINDS[code] ?? 'unknown', bytes: readU32BE(data, at + 1) }
}

/**
 * Parse a version response (FC 0x47).
 * Layout: `[FC][status][version ASCII...]` (no NUL terminator on the wire).
 */
export function parseGetVersionResponse(data: Uint8Array): DebugVersionResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.DEBUG_GET_VERSION) {
    return { success: false, error: 'Function code mismatch' }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, error: statusError(status) }
  }

  const version = new TextDecoder('utf-8').decode(data.subarray(2)).replace(/\0+$/, '').trim()
  return { success: true, version }
}

/** FC and status checks shared by both FC 0x48 frame shapes; null when the reply is SUCCESS. */
function checkIdentityHeader(data: Uint8Array): { error: string; unsupported?: boolean } | null {
  if (data.length < 2) {
    return { error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.DEBUG_GET_DEVICE_ID) {
    return { error: 'Function code mismatch' }
  }

  // LIC_UNSUPPORTED: the target says it has no identity to license against
  // (a runtime-v4 host with no device-tree serial). Kept distinguishable so the
  // flow lands on the terminal 'unsupported' outcome instead of a retryable
  // check-failed (review 2026-08-20, R2/E5).
  if (status === ModbusDebugResponse.LIC_UNSUPPORTED) {
    return { error: statusError(status), unsupported: true }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { error: statusError(status) }
  }
  return null
}

/** Runtime-v4 frame: `[FC][status][id_len:u8][id_bytes...]`; `id_len === 0` is a valid SUCCESS reply. */
function parseIdentityFrame(data: Uint8Array): { bytes: Uint8Array } | { error: string; unsupported?: boolean } {
  const bad = checkIdentityHeader(data)
  if (bad) return bad

  if (data.length < 3) {
    return { error: `Incomplete identity response (${data.length} bytes, expected at least 3)` }
  }

  const idLen = readU8(data, 2)
  if (data.length < 3 + idLen) {
    return { error: `Incomplete identity data (expected ${idLen} bytes, got ${data.length - 3})` }
  }

  return { bytes: data.slice(3, 3 + idLen) }
}

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/** LIC_ID_KIND_* in license_platform.h. */
const ID_SOURCE_KINDS: Readonly<Record<number, DeviceIdSourceKind | undefined>> = { 1: 'hardware', 2: 'generated' }

/**
 * BARE METAL. Frame: `[FC][status][count:u8]` then `[kind:u8][len:u8][bytes]`
 * per source. The bytes are raw; the editor derives the device_id. Count 0
 * means this board has no ID yet.
 */
export function parseGetDeviceIdResponse(data: Uint8Array): DebugDeviceIdResult {
  const bad = checkIdentityHeader(data)
  if (bad) {
    return bad.unsupported
      ? { success: false, unsupported: true, error: bad.error }
      : { success: false, error: bad.error }
  }
  if (data.length < 3) {
    return { success: false, error: `Incomplete identity response (${data.length} bytes, expected at least 3)` }
  }

  const count = readU8(data, 2)
  const sources: DeviceIdSource[] = []
  let pos = 3
  for (let i = 0; i < count; i++) {
    if (data.length < pos + 2) {
      return { success: false, error: `Incomplete identity source ${i + 1} of ${count}` }
    }
    const kind = ID_SOURCE_KINDS[readU8(data, pos)]
    const len = readU8(data, pos + 1)
    if (kind === undefined) {
      return { success: false, error: `Unknown identity source kind 0x${readU8(data, pos).toString(16)}` }
    }
    if (len === 0 || data.length < pos + 2 + len) {
      return { success: false, error: `Incomplete identity source ${i + 1} of ${count}` }
    }
    sources.push({ kind, bytes: data.slice(pos + 2, pos + 2 + len) })
    pos += 2 + len
  }
  return { success: true, sources }
}

/**
 * RUNTIME-V4. The bytes are the RAW device-tree anchor; the editor still derives
 * the device_id from them (`deriveDeviceId`). The caller re-normalizes the
 * trailing bytes: see websocket-debug-transport.
 */
export function parseGetAnchorResponse(data: Uint8Array): DebugAnchorResult {
  const parsed = parseIdentityFrame(data)
  if ('error' in parsed) {
    return parsed.unsupported
      ? { success: false, unsupported: true, error: parsed.error }
      : { success: false, error: parsed.error }
  }
  return { success: true, anchor: parsed.bytes, anchorHex: toHex(parsed.bytes) }
}

/**
 * Parse a write-license response (FC 0x49).
 * Layout: `[FC][status]`. SUCCESS → `{ success: true, status }`. LIC_UNSUPPORTED
 * (the board has no backend) is a valid device state → `{ success: true,
 * unsupported: true }`, not a transport error. Any other non-SUCCESS status is a
 * device-side failure surfaced as `{ success: false, error }`.
 */
export function parseWriteLicenseResponse(data: Uint8Array): DebugLicenseWriteResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.DEBUG_WRITE_LICENSE) {
    return { success: false, error: 'Function code mismatch' }
  }

  if (status === ModbusDebugResponse.LIC_UNSUPPORTED) {
    return { success: true, status, unsupported: true }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, status, error: statusError(status) }
  }

  return { success: true, status }
}

/**
 * Parse a board-ID provisioning response (FC 0x4E): `[FC][status]`.
 * BOARD_ID_TAKEN and LIC_UNSUPPORTED are device states (`success: true`);
 * LIC_CORRUPT means the board refused the ID itself.
 */
export function parseProvisionBoardIdResponse(data: Uint8Array): DebugBoardIdProvisionResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.PROVISION_BOARD_ID) {
    return { success: false, error: 'Function code mismatch' }
  }
  if (status === ModbusDebugResponse.SUCCESS) return { success: true, status }
  if (status === ModbusDebugResponse.BOARD_ID_TAKEN) return { success: true, status, taken: true }
  if (status === ModbusDebugResponse.LIC_UNSUPPORTED) return { success: true, status, unsupported: true }
  if (status === ModbusDebugResponse.LIC_CORRUPT) {
    return { success: false, status, error: 'The board refused the board ID as invalid' }
  }
  return { success: false, status, error: statusError(status) }
}

/**
 * Parse a read-license response (FC 0x4A).
 * Layout (OK):    `[FC][status=SUCCESS][len:U16BE][blob...]`.
 * Layout (other): `[FC][status]` — no len, no blob.
 *
 * `len` is BIG-ENDIAN (readU16BE) — the wire convention — while the blob it
 * frames is little-endian content. LIC_EMPTY / LIC_CORRUPT / LIC_UNSUPPORTED are
 * valid device states (`success: true` with the corresponding flag), not
 * transport errors.
 */
export function parseReadLicenseResponse(data: Uint8Array): DebugLicenseReadResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }

  const fc = readU8(data, 0)
  const status = readU8(data, 1)

  if (fc !== ModbusFunctionCode.DEBUG_READ_LICENSE) {
    return { success: false, error: 'Function code mismatch' }
  }

  if (status === ModbusDebugResponse.LIC_EMPTY) {
    return { success: true, status, empty: true }
  }

  if (status === ModbusDebugResponse.LIC_CORRUPT) {
    return { success: true, status, corrupt: true }
  }

  if (status === ModbusDebugResponse.LIC_UNSUPPORTED) {
    return { success: true, status, unsupported: true }
  }

  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, status, error: statusError(status) }
  }

  if (data.length < 4) {
    return { success: false, status, error: `Incomplete license response (${data.length} bytes, expected at least 4)` }
  }

  const len = readU16BE(data, 2)
  if (data.length < 4 + len) {
    return {
      success: false,
      status,
      error: `Incomplete license blob (expected ${len} bytes, got ${data.length - 4})`,
    }
  }

  return { success: true, status, blob: data.slice(4, 4 + len) }
}

/**
 * Extract the function code from a Modbus PDU response.
 * Returns `undefined` if the buffer is empty.
 */
export function responseFunctionCode(data: Uint8Array): number | undefined {
  return data.length > 0 ? readU8(data, 0) : undefined
}

// ---------------------------------------------------------------------------
// FC 0x4b — run/stop command
//
// Command only. Reading the state is `buildGetStatusRequest` /
// `parseGetStatusResponse` (FC 0x46) above, which already reports it.
// ---------------------------------------------------------------------------

/**
 * What FC 0x4b can ask for: run, stop, or a COLD restart — IEC 61131-3 Figure 9
 * rule 4 (p.57), every variable, RETAIN included, back to its initial value and
 * the stored retained values replaced by them, then RUN. On the wire the cold
 * restart is request byte 0x03 (0x02 is PLC_STATE_ERROR in the replies). It is
 * accepted from STOP only (status 0x88 while running). A firmware older than the
 * cold restart reads 0x03 as STOP and stays stopped; the caller checks the state
 * afterwards to tell the two apart.
 */
export type PlcSetStateRequest = PlcRuntimeState.RUNNING | PlcRuntimeState.STOPPED | 'cold-restart'

/** FC 0x4b request byte for a cold restart. */
export const PLC_REQUEST_COLD_RESTART = 0x03

export function buildPlcSetStateRequest(state: PlcSetStateRequest): Uint8Array {
  const pdu = alloc(2)
  writeU8(pdu, 0, ModbusFunctionCode.PLC_SET_STATE)
  writeU8(pdu, 1, state === 'cold-restart' ? PLC_REQUEST_COLD_RESTART : state === PlcRuntimeState.RUNNING ? 1 : 0)
  return pdu
}

/**
 * Parse a run/stop command acknowledgement.
 *
 * Three outcomes the caller must tell apart:
 *   - success: the request was accepted; `state` is as of the last scan.
 *   - `refusedBySwitch`: a RUN was rejected because the hardware switch reads
 *     STOP. The editor turns this into the "flip the switch" warning, not an
 *     error.
 *   - `unsupported`: the target answered the Modbus exception form (FC | 0x80),
 *     i.e. firmware built before the run/stop state machine. The editor degrades
 *     to "rebuild and upload" so field devices never look broken.
 */
export function parsePlcSetStateResponse(data: Uint8Array): PlcControlResult {
  if (data.length < 1) {
    return { success: false, error: 'Response too short' }
  }

  const fc = readU8(data, 0)
  if (fc === (ModbusFunctionCode.PLC_SET_STATE as number) + 0x80) {
    return { success: false, unsupported: true, error: 'Firmware does not implement run/stop control' }
  }
  if (fc !== (ModbusFunctionCode.PLC_SET_STATE as number)) {
    return { success: false, error: 'Function code mismatch' }
  }
  if (data.length < 4) {
    return { success: false, error: 'Response too short' }
  }

  const status = readU8(data, 1)
  const result: PlcControlResult = {
    success: status === (ModbusDebugResponse.SUCCESS as number),
    state: readU8(data, 2),
    switchPosition: readU8(data, 3),
  }
  if (status === (ModbusDebugResponse.REFUSED_BY_SWITCH as number)) {
    result.refusedBySwitch = true
    result.error = 'Refused: the hardware mode switch is in STOP'
  } else if (!result.success) {
    result.error = statusError(status)
  }
  return result
}

// ---------------------------------------------------------------------------
// FC 0x64 — per-task statistics (RTOS mode)
//
//   request:  [FC=0x64] [flags: U8] [firstTask: U8]
//             (flags bit 0: start a new window once the last task has been read)
//   response: [FC=0x64] [status] [version=2|3|4: U8]
//             [taskTotal: U8] [firstTask: U8] [taskCount: U8]
//             then per task [nameLen: U8] [name...] [12 x U32BE]
//             (version 3+:) [core: U8] [coreWanted: U8], 0xFF = Auto
//             (version 4:) [flags: U8] [stuckCount: U16BE] [stackBytes: U32BE]
//               flags bit 0: a stuck scan stops the PLC; bit 1: stuck now,
//               kept running (Stop PLC if stuck: No)
//             [serviceCount: U8] then per service [3 x U32BE]
//             [dispatcherStack, heapFree, heapMinFree, baseTickUs,
//              retainLateMaxUs: 5 x U32BE]
//
// A reply holds as many tasks as fit one frame (three or four); the reader asks
// again from firstTask + taskCount until it has taskTotal.
// ---------------------------------------------------------------------------

const MODBUS_EXCEPTION_ILLEGAL_FUNCTION = 0x01
/** Version 2, 3 with each task's core (firmware since the Core setting), and 4
 *  with its stuck setting, state and count and its stack (since those settings). */
const TASK_STATS_VERSIONS = [2, 3, 4]
const TASK_STATS_TASK_U32S = 12
/** Bytes after a task's values: none in version 2, its core and the one set in 3. */
const taskStatsCoreBytes = (version: number): number => (version >= 3 ? 2 : 0)
/** Bytes after those in version 4: flags, stuck count (U16), stack (U32). */
const taskStatsStuckBytes = (version: number): number => (version >= 4 ? 7 : 0)
const CORE_AUTO = 0xff
const TASK_STATS_TAIL_U32S = 5
/** The most tasks a board has (OPENPLC_RTOS_MAX_WORKERS), so the most pages. */
const TASK_STATS_MAX_PAGES = 32

export function buildGetTaskStatsRequest(firstTask = 0, resetWindow = false): Uint8Array {
  const buf = alloc(3)
  writeU8(buf, 0, ModbusFunctionCode.DEBUG_GET_TASK_STATS)
  writeU8(buf, 1, resetWindow ? 1 : 0)
  writeU8(buf, 2, firstTask)
  return buf
}

/**
 * The length a task-statistics reply PDU will have, from as much of it as has
 * arrived, or null until that can be told. For a transport that has to frame
 * the reply itself (serial), since the length follows only from the task names.
 */
export function taskStatsPduLength(pdu: Uint8Array): number | null {
  if (pdu.length < 2) return null
  if (readU8(pdu, 0) & 0x80 || readU8(pdu, 1) !== (ModbusDebugResponse.SUCCESS as number)) return 2
  if (pdu.length < 6) return null
  const coreBytes = taskStatsCoreBytes(readU8(pdu, 2)) + taskStatsStuckBytes(readU8(pdu, 2))
  let length = 6
  for (let task = 0; task < readU8(pdu, 5); task++) {
    if (pdu.length <= length) return null
    length += 1 + readU8(pdu, length) + TASK_STATS_TASK_U32S * 4 + coreBytes
  }
  if (pdu.length <= length) return null
  return length + 1 + readU8(pdu, length) * 12 + TASK_STATS_TAIL_U32S * 4
}

/** One reply: a page of the tasks, and everything else the board reports. */
export interface TaskStatsPage {
  taskTotal: number
  firstTask: number
  stats: RtosStats
}

export type TaskStatsPageResult =
  | { success: true; page: TaskStatsPage }
  | { success: false; unsupported?: boolean; error: string }

export function parseGetTaskStatsPage(data: Uint8Array): TaskStatsPageResult {
  if (data.length < 2) {
    return { success: false, error: `Invalid response: too short (${data.length} bytes)` }
  }
  const fc = readU8(data, 0)
  if (fc === (ModbusFunctionCode.DEBUG_GET_TASK_STATS as number) + 0x80) {
    const exception = readU8(data, 1)
    return exception === MODBUS_EXCEPTION_ILLEGAL_FUNCTION
      ? { success: false, unsupported: true, error: 'The board is not running in RTOS mode' }
      : { success: false, error: `Exception 0x${exception.toString(16)}` }
  }
  if (fc !== ModbusFunctionCode.DEBUG_GET_TASK_STATS) {
    return { success: false, error: 'Function code mismatch' }
  }
  const status = readU8(data, 1)
  if (status !== ModbusDebugResponse.SUCCESS) {
    return { success: false, error: statusError(status) }
  }

  const truncated = { success: false as const, error: 'Incomplete task statistics' }
  let offset = 2
  if (data.length < offset + 4) return truncated
  const version = readU8(data, offset)
  if (!TASK_STATS_VERSIONS.includes(version)) {
    return {
      success: false,
      error: `Task statistics version ${version} is not supported: upload the project again to update the firmware`,
    }
  }
  const taskTotal = readU8(data, offset + 1)
  const firstTask = readU8(data, offset + 2)
  const taskCount = readU8(data, offset + 3)
  offset += 4

  const u32s = (count: number): number[] | undefined => {
    if (data.length < offset + count * 4) return undefined
    const values = Array.from({ length: count }, (_, i) => readU32BE(data, offset + i * 4))
    offset += count * 4
    return values
  }

  const tasks: RtosTaskStats[] = []
  for (let i = 0; i < taskCount; i++) {
    if (data.length < offset + 1) return truncated
    const nameLength = readU8(data, offset)
    if (data.length < offset + 1 + nameLength) return truncated
    const name = new TextDecoder('utf-8').decode(data.subarray(offset + 1, offset + 1 + nameLength))
    offset += 1 + nameLength
    const values = u32s(TASK_STATS_TASK_U32S)
    if (!values) return truncated
    let cores: { core?: number; coreWanted?: number } = {}
    if (taskStatsCoreBytes(version) > 0) {
      if (data.length < offset + 2) return truncated
      const core = readU8(data, offset)
      const wanted = readU8(data, offset + 1)
      offset += 2
      cores = {
        ...(core !== CORE_AUTO ? { core } : {}),
        ...(wanted !== CORE_AUTO ? { coreWanted: wanted } : {}),
      }
    }
    let stuck: { stopsOnStuck?: boolean; stuckNow?: boolean; stuckCount?: number; stackBytes?: number } = {}
    if (taskStatsStuckBytes(version) > 0) {
      if (data.length < offset + 7) return truncated
      const flags = readU8(data, offset)
      stuck = {
        stopsOnStuck: (flags & 0x01) !== 0,
        stuckNow: (flags & 0x02) !== 0,
        stuckCount: (readU8(data, offset + 1) << 8) | readU8(data, offset + 2),
        stackBytes: readU32BE(data, offset + 3),
      }
      offset += 7
    }
    const [
      releases,
      overruns,
      scanMinUs,
      scanAvgUs,
      scanMaxUs,
      latencyAvgUs,
      latencyMaxUs,
      cycleMinUs,
      cycleMaxUs,
      stackFreeBytes,
      busyUs,
      periodUs,
    ] = values
    tasks.push({
      name,
      releases,
      overruns,
      scanMinUs,
      scanAvgUs,
      scanMaxUs,
      latencyAvgUs,
      latencyMaxUs,
      cycleMinUs,
      cycleMaxUs,
      stackFreeBytes,
      busyUs,
      periodUs,
      ...cores,
      ...stuck,
    })
  }

  if (data.length < offset + 1) return truncated
  const serviceCount = readU8(data, offset)
  offset += 1
  const services: RtosServiceStats[] = []
  for (let i = 0; i < serviceCount; i++) {
    const values = u32s(3)
    if (!values) return truncated
    services.push({ iterationMaxUs: values[0], busyReplies: values[1], stackFreeBytes: values[2] })
  }

  const tail = u32s(TASK_STATS_TAIL_U32S)
  if (!tail) return truncated
  return {
    success: true,
    page: {
      taskTotal,
      firstTask,
      stats: {
        tasks,
        services,
        dispatcherStackFreeBytes: tail[0],
        heapFreeBytes: tail[1],
        heapMinFreeBytes: tail[2],
        baseTickUs: tail[3],
        retainLateMaxUs: tail[4],
      },
    },
  }
}

/**
 * Every task's statistics, a page at a time. `fetchPage` sends one request (from
 * buildGetTaskStatsRequest) and returns the reply PDU. The window reset rides on
 * every request; the board applies it only once the last task has been read.
 * Services, memory and the rest come from the last page.
 */
export async function readTaskStats(
  fetchPage: (request: Uint8Array) => Promise<Uint8Array>,
  resetWindow = false,
): Promise<DebugTaskStatsResult> {
  const tasks: RtosTaskStats[] = []
  let last: TaskStatsPage | undefined
  for (let page = 0; page < TASK_STATS_MAX_PAGES; page++) {
    const result = parseGetTaskStatsPage(await fetchPage(buildGetTaskStatsRequest(tasks.length, resetWindow)))
    if (!result.success) return result
    if (result.page.firstTask !== tasks.length) {
      return { success: false, error: 'Task statistics out of order' }
    }
    tasks.push(...result.page.stats.tasks)
    last = result.page
    if (tasks.length >= result.page.taskTotal) break
    if (result.page.stats.tasks.length === 0) {
      return { success: false, error: 'A task name does not fit the reply frame' }
    }
  }
  if (!last || tasks.length < last.taskTotal) return { success: false, error: 'Incomplete task statistics' }
  return { success: true, stats: { ...last.stats, tasks } }
}
