import { randomBytes, timingSafeEqual } from "node:crypto";
import { PROTOCOL_VERSION } from "../constants.ts";

/** 4-byte ASCII magic: "ATTH" (Antigravity Tether) */
export const MUX_MAGIC = Buffer.from([0x41, 0x54, 0x54, 0x48]);
export const MUX_MAGIC_U32 = 0x41545448 as const;
export const MUX_HEADER_SIZE = 16 as const;
export const MUX_MAX_PAYLOAD_SIZE = 256 * 1024;
export const MUX_AUTH_TOKEN_LENGTH = 32 as const;

export const FrameType = {
  AUTH: 0x01,
  AUTH_OK: 0x02,
  AUTH_ERR: 0x03,
  OPEN: 0x04,
  OPEN_OK: 0x05,
  OPEN_ERR: 0x06,
  DATA: 0x07,
  WINDOW_UPDATE: 0x08,
  FIN: 0x09,
  RST: 0x0a,
  PING: 0x0b,
  PONG: 0x0c,
} as const;

export type FrameType = (typeof FrameType)[keyof typeof FrameType];

const VALID_FRAME_TYPES = new Set<number>(Object.values(FrameType));

export interface MuxFrame {
  version: number;
  type: FrameType;
  flags: number;
  streamId: number;
  payload: Buffer;
}

export type OpenMode = "connect" | "http";

export interface OpenTarget {
  mode: OpenMode;
  host: string;
  port: number;
}

export interface MuxErrorPayload {
  code: string;
  message: string;
}

export interface MuxPingPayload {
  seq: number;
  timestampMs: number;
}

export class MuxProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MuxProtocolError";
    this.code = code;
  }
}

export class MuxOpenError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MuxOpenError";
    this.code = code;
  }
}

export class MuxResetError extends Error {
  readonly reason: string;

  constructor(reason = "Stream reset by peer") {
    super(reason);
    this.name = "MuxResetError";
    this.reason = reason;
  }
}

export function isValidFrameType(value: number): value is FrameType {
  return VALID_FRAME_TYPES.has(value);
}

/**
 * Encodes a single binary mux frame with the 16-byte header:
 * [0..3]  Magic ("ATTH")
 * [4]     Version (1)
 * [5]     FrameType
 * [6..7]  Flags (uint16 BE)
 * [8..11] StreamId (uint32 BE)
 * [12..15] PayloadLength (uint32 BE)
 */
export function encodeFrame(
  type: FrameType,
  streamId: number,
  payload?: Buffer,
  flags = 0,
  version: number = PROTOCOL_VERSION,
): Buffer {
  if (!isValidFrameType(type)) {
    throw new MuxProtocolError("INVALID_FRAME_TYPE", `Invalid frame type: ${String(type)}`);
  }
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) {
    throw new MuxProtocolError("INVALID_STREAM_ID", `Invalid streamId: ${String(streamId)}`);
  }
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff) {
    throw new MuxProtocolError("INVALID_FLAGS", `Invalid flags: ${String(flags)}`);
  }

  const body = payload ?? Buffer.alloc(0);
  if (body.length > MUX_MAX_PAYLOAD_SIZE) {
    throw new MuxProtocolError(
      "PAYLOAD_TOO_LARGE",
      `Payload length ${body.length} exceeds maximum ${MUX_MAX_PAYLOAD_SIZE}`,
    );
  }

  const frame = Buffer.allocUnsafe(MUX_HEADER_SIZE + body.length);
  frame.writeUInt32BE(MUX_MAGIC_U32, 0);
  frame.writeUInt8(version & 0xff, 4);
  frame.writeUInt8(type, 5);
  frame.writeUInt16BE(flags, 6);
  frame.writeUInt32BE(streamId >>> 0, 8);
  frame.writeUInt32BE(body.length >>> 0, 12);
  if (body.length > 0) {
    body.copy(frame, MUX_HEADER_SIZE);
  }
  return frame;
}

export interface FrameDecoderOptions {
  maxPayloadSize?: number;
}

interface PendingHeader {
  version: number;
  type: FrameType;
  flags: number;
  streamId: number;
  payloadLength: number;
}

/**
 * Streaming incremental binary frame decoder.
 * Uses a chunk queue with head offset to avoid O(n^2) Buffer.concat copying across TCP splits.
 */
export class FrameDecoder {
  private readonly maxPayloadSize: number;
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private bufferedBytes = 0;
  private pendingHeader: PendingHeader | null = null;

  constructor(options?: FrameDecoderOptions) {
    this.maxPayloadSize = options?.maxPayloadSize ?? MUX_MAX_PAYLOAD_SIZE;
  }

  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  reset(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.pendingHeader = null;
  }

  push(chunk: Buffer): MuxFrame[] {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
    }

    const frames: MuxFrame[] = [];

    while (true) {
      if (this.pendingHeader === null) {
        if (this.bufferedBytes < MUX_HEADER_SIZE) {
          break;
        }
        const headerBuf = this.consumeBytes(MUX_HEADER_SIZE);
        const magic = headerBuf.readUInt32BE(0);
        if (magic !== MUX_MAGIC_U32) {
          this.reset();
          throw new MuxProtocolError(
            "BAD_MAGIC",
            `Invalid mux frame magic: 0x${magic.toString(16).padStart(8, "0")}`,
          );
        }

        const version = headerBuf.readUInt8(4);
        if (version !== PROTOCOL_VERSION) {
          this.reset();
          throw new MuxProtocolError(
            "UNSUPPORTED_VERSION",
            `Unsupported mux protocol version: ${version}`,
          );
        }

        const rawType = headerBuf.readUInt8(5);
        if (!isValidFrameType(rawType)) {
          this.reset();
          throw new MuxProtocolError("INVALID_FRAME_TYPE", `Unknown frame type: 0x${rawType.toString(16)}`);
        }

        const flags = headerBuf.readUInt16BE(6);
        const streamId = headerBuf.readUInt32BE(8);
        const payloadLength = headerBuf.readUInt32BE(12);

        if (payloadLength > this.maxPayloadSize) {
          this.reset();
          throw new MuxProtocolError(
            "PAYLOAD_TOO_LARGE",
            `Frame payload length ${payloadLength} exceeds limit ${this.maxPayloadSize}`,
          );
        }

        this.pendingHeader = {
          version,
          type: rawType,
          flags,
          streamId,
          payloadLength,
        };
      }

      if (this.bufferedBytes < this.pendingHeader.payloadLength) {
        break;
      }

      const payload =
        this.pendingHeader.payloadLength === 0
          ? Buffer.alloc(0)
          : this.consumeBytes(this.pendingHeader.payloadLength);

      frames.push({
        version: this.pendingHeader.version,
        type: this.pendingHeader.type,
        flags: this.pendingHeader.flags,
        streamId: this.pendingHeader.streamId,
        payload,
      });

      this.pendingHeader = null;
    }

    return frames;
  }

  private consumeBytes(length: number): Buffer {
    if (length === 0) {
      return Buffer.alloc(0);
    }

    const first = this.chunks[0];
    if (!first) {
      throw new MuxProtocolError("INTERNAL_UNDERFLOW", "Decoder buffer underflow");
    }

    const availableInFirst = first.length - this.headOffset;
    if (availableInFirst >= length) {
      const slice = first.subarray(this.headOffset, this.headOffset + length);
      this.headOffset += length;
      this.bufferedBytes -= length;
      if (this.headOffset === first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return slice;
    }

    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const current = this.chunks[0];
      if (!current) {
        throw new MuxProtocolError("INTERNAL_UNDERFLOW", "Decoder buffer underflow");
      }
      const avail = current.length - this.headOffset;
      const toCopy = Math.min(avail, length - written);
      current.copy(out, written, this.headOffset, this.headOffset + toCopy);
      written += toCopy;
      this.headOffset += toCopy;
      this.bufferedBytes -= toCopy;
      if (this.headOffset === current.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }

    return out;
  }
}

const OPEN_MODE_CONNECT = 0x01;
const OPEN_MODE_HTTP = 0x02;

/**
 * Encodes an OPEN payload:
 * [0]    mode (1 = connect, 2 = http)
 * [1..2] port (uint16 BE)
 * [3..4] hostByteLength (uint16 BE)
 * [5..]  host UTF-8 bytes
 */
export function encodeOpenPayload(target: OpenTarget): Buffer {
  const host = target.host.trim();
  if (host.length === 0) {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", "OPEN target host must not be empty");
  }
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", `Invalid OPEN target port: ${target.port}`);
  }
  const modeByte =
    target.mode === "connect"
      ? OPEN_MODE_CONNECT
      : target.mode === "http"
        ? OPEN_MODE_HTTP
        : null;
  if (modeByte === null) {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", `Invalid OPEN mode: ${String(target.mode)}`);
  }

  const hostBuf = Buffer.from(host, "utf8");
  if (hostBuf.length > 0xffff) {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", "OPEN target host exceeds 65535 bytes");
  }

  const out = Buffer.allocUnsafe(5 + hostBuf.length);
  out.writeUInt8(modeByte, 0);
  out.writeUInt16BE(target.port, 1);
  out.writeUInt16BE(hostBuf.length, 3);
  hostBuf.copy(out, 5);
  return out;
}

export function decodeOpenPayload(payload: Buffer): OpenTarget {
  if (payload.length < 5) {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", "OPEN payload shorter than 5 bytes");
  }
  const modeByte = payload.readUInt8(0);
  let mode: OpenMode;
  if (modeByte === OPEN_MODE_CONNECT) {
    mode = "connect";
  } else if (modeByte === OPEN_MODE_HTTP) {
    mode = "http";
  } else {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", `Unknown OPEN mode byte: ${modeByte}`);
  }

  const port = payload.readUInt16BE(1);
  if (port < 1 || port > 65535) {
    throw new MuxProtocolError("INVALID_OPEN_PAYLOAD", `Invalid OPEN port: ${port}`);
  }

  const hostLen = payload.readUInt16BE(3);
  if (hostLen === 0 || payload.length !== 5 + hostLen) {
    throw new MuxProtocolError(
      "INVALID_OPEN_PAYLOAD",
      `Malformed OPEN host length ${hostLen} for payload size ${payload.length}`,
    );
  }

  const host = payload.subarray(5, 5 + hostLen).toString("utf8");
  return { mode, host, port };
}

export function encodeWindowUpdatePayload(increment: number): Buffer {
  if (!Number.isInteger(increment) || increment <= 0 || increment > 0xffffffff) {
    throw new MuxProtocolError(
      "INVALID_WINDOW_UPDATE",
      `WINDOW_UPDATE increment must be a positive uint32, got ${String(increment)}`,
    );
  }
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32BE(increment >>> 0, 0);
  return out;
}

export function decodeWindowUpdatePayload(payload: Buffer): number {
  if (payload.length !== 4) {
    throw new MuxProtocolError(
      "INVALID_WINDOW_UPDATE",
      `WINDOW_UPDATE payload must be 4 bytes, got ${payload.length}`,
    );
  }
  const increment = payload.readUInt32BE(0);
  if (increment === 0) {
    throw new MuxProtocolError("INVALID_WINDOW_UPDATE", "WINDOW_UPDATE increment must be > 0");
  }
  return increment;
}

export function encodeAuthPayload(token: Buffer): Buffer {
  if (token.length !== MUX_AUTH_TOKEN_LENGTH) {
    throw new MuxProtocolError(
      "INVALID_AUTH_TOKEN",
      `AUTH token must be ${MUX_AUTH_TOKEN_LENGTH} bytes, got ${token.length}`,
    );
  }
  return Buffer.from(token);
}

export function decodeAuthPayload(payload: Buffer): Buffer {
  if (payload.length !== MUX_AUTH_TOKEN_LENGTH) {
    throw new MuxProtocolError(
      "INVALID_AUTH_TOKEN",
      `AUTH payload must be ${MUX_AUTH_TOKEN_LENGTH} bytes, got ${payload.length}`,
    );
  }
  return Buffer.from(payload);
}

export function encodeErrorPayload(code: string, message: string): Buffer {
  return Buffer.from(JSON.stringify({ code, message }), "utf8");
}

export function decodeErrorPayload(payload: Buffer): MuxErrorPayload {
  if (payload.length === 0) {
    return { code: "UNKNOWN", message: "" };
  }
  try {
    const parsed: unknown = JSON.parse(payload.toString("utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const rec = parsed as Record<string, unknown>;
      return {
        code: typeof rec["code"] === "string" ? rec["code"] : "UNKNOWN",
        message: typeof rec["message"] === "string" ? rec["message"] : "",
      };
    }
  } catch {
    // Fall back to raw UTF-8 string
  }
  return { code: "UNKNOWN", message: payload.toString("utf8") };
}

export function encodePingPayload(seq: number, timestampMs: number = Date.now()): Buffer {
  const buf = Buffer.allocUnsafe(12);
  buf.writeUInt32BE(seq >>> 0, 0);
  buf.writeDoubleBE(timestampMs, 4);
  return buf;
}

export function decodePingPayload(payload: Buffer): MuxPingPayload {
  if (payload.length < 12) {
    return { seq: 0, timestampMs: 0 };
  }
  return {
    seq: payload.readUInt32BE(0),
    timestampMs: payload.readDoubleBE(4),
  };
}

/**
 * Generates a cryptographically random 256-bit (32-byte) tunnel authentication token.
 */
export function generateAuthToken(): Buffer {
  return randomBytes(MUX_AUTH_TOKEN_LENGTH);
}

export function tokenToHex(token: Buffer): string {
  if (token.length !== MUX_AUTH_TOKEN_LENGTH) {
    throw new MuxProtocolError(
      "INVALID_AUTH_TOKEN",
      `Token must be ${MUX_AUTH_TOKEN_LENGTH} bytes, got ${token.length}`,
    );
  }
  return token.toString("hex");
}

export function tokenFromHex(hex: string): Buffer {
  const trimmed = hex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new MuxProtocolError(
      "INVALID_AUTH_TOKEN",
      "Hex auth token must be exactly 64 hexadecimal characters (32 bytes)",
    );
  }
  return Buffer.from(trimmed, "hex");
}

/**
 * Constant-time comparison of two 32-byte authentication tokens.
 */
export function verifyAuthToken(expected: Buffer, actual: Buffer): boolean {
  if (
    expected.length !== MUX_AUTH_TOKEN_LENGTH ||
    actual.length !== MUX_AUTH_TOKEN_LENGTH ||
    expected.length !== actual.length
  ) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}
