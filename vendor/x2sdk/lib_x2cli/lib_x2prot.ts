// Copyright (C) 2026 AlgoX2 Corp
//
// License: Apache
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// Target: tslib_x2cli (custom) -- The TypeScript client of X2: the x2cli library, its loop, its tools and its tests
// Source: ts/lib_x2cli/lib_x2prot.ts
//

// The rules of the C++ lib_x2prot that the TypeScript client shares, under the
// C++ names: the id of a payload schema, with a SHA-256 of its own, since the
// browser's is asynchronous; the rows of an app's openacr layout; and the reads
// of a field out of a message.  Any principal may register a layout, so every
// offset and width a layout gives comes off the wire, and a read refuses a
// field that reaches past its message.  Beside them it holds the stream
// address: its split, its position range and its key part.  The module holds
// no socket, clock or timer, so the x2cli library may import it.

import { FldtypeEnum } from "../gen/algo_gen";
import { Appmsg_type_Enum } from "../gen/x2db_gen";
import * as x2 from "../gen/x2_gen";
import { ReadTuple, Uuid } from "./algo_lib";

// The length of ams.MsgHeader, the header that frames every message.
export const HDR_LEN = 8;

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// The SHA-256 digest of DATA (FIPS 180-4), as OpenSSL's SHA256 computes it for
// lib_x2prot::GetSchemaId.
export function Sha256(data: Uint8Array): Uint8Array {
  const n = data.length;
  const total = Math.ceil((n + 9) / 64) * 64;
  const msg = new Uint8Array(total);
  msg.set(data);
  msg[n] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(total - 8, Math.floor((n * 8) / 2 ** 32));
  view.setUint32(total - 4, (n * 8) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, r: number) => (x >>> r) | (x << (32 - r));
  for (let b = 0; b < total; b += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(b + 4 * i);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, bb, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (s0 + maj) >>> 0;
      [hh, g, f, e, d, c, bb, a] = [g, f, e, (d + t1) >>> 0, c, bb, a, (t1 + t2) >>> 0];
    }
    h[0] += a;
    h[1] += bb;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  const ret = new Uint8Array(32);
  const rv = new DataView(ret.buffer);
  h.forEach((v, i) => rv.setUint32(4 * i, v));
  return ret;
}

const enc = new TextEncoder();

// The id of the schema of x2.Schemakind value KIND, message name NAME and text
// TEXT (lib_x2prot::GetSchemaId): the first 128 bits of SHA-256 over the
// kind's byte, the name, one zero byte and the text.  TEXT is the bytes of
// x2.SchemaMsg.text, or a string read as UTF-8.
export function GetSchemaId(kind: number, name: string, text: string | Uint8Array): Uint8Array {
  const n = enc.encode(name);
  const t = typeof text === "string" ? enc.encode(text) : text;
  const buf = new Uint8Array(2 + n.length + t.length);
  buf[0] = kind;
  buf.set(n, 1);
  buf.set(t, 2 + n.length);
  return Sha256(buf).subarray(0, 16);
}

// The 16 bytes ID of a schema id as x2.SchemaId prints them, the key
// /sys/schema stores the schema under.
export function SchemaIdText(id: Uint8Array): string {
  return Uuid(id);
}

// The first row of the openacr layout TEXT, its gendb.msg row
// (lib_x2prot::GetOpenacrFirstRow).
export function GetOpenacrFirstRow(text: string): string {
  return text.split("\n", 1)[0];
}

// The gendb.msg row of an openacr layout.
export interface Msg {
  ctype: string;
  payloadhdr: string;
  type: number;
  len: number;
}

// The decimal number TEXT holds, with a minus allowed when SIGNED, 0 for an
// empty TEXT, and null for any other text.
function ReadNum(text: string, signed: boolean): number | null {
  if (text === "") {
    return 0;
  }
  return (signed ? /^-?\d+$/ : /^\d+$/).test(text) ? Number(text) : null;
}

// The gendb.msg row LINE holds, or null when LINE holds no such row or a type
// or length that does not read (gendb::Msg_ReadStrptrMaybe).
export function ReadMsg(line: string): Msg | null {
  const tup = ReadTuple(line);
  const type = ReadNum(tup.get("type"), false);
  const len = ReadNum(tup.get("len"), true);
  const ok = tup.head === "gendb.msg" && type !== null && len !== null;
  return ok ? { ctype: tup.get("ctype"), payloadhdr: tup.get("payloadhdr"), type: type!, len: len! } : null;
}

// One gendb.msgfield row of an openacr layout.
export interface Msgfield {
  msgfield: string;
  fldtype: number;
  arg: string;
  offset: number;
  width: number;
  aux: number;
}

// The ctype of field ROW, its key up to the last slash (gendb.Msgfield.msg).
export function MsgfieldMsg(row: Msgfield): string {
  const i = row.msgfield.lastIndexOf("/");
  return i >= 0 ? row.msgfield.slice(0, i) : "";
}

// The name of field ROW, its key after the last slash (gendb.Msgfield.name).
export function MsgfieldName(row: Msgfield): string {
  return row.msgfield.slice(row.msgfield.lastIndexOf("/") + 1);
}

// The gendb.msgfield row LINE holds, or null when LINE holds no such row, or a
// layout name, offset, width or aux that does not read
// (gendb::Msgfield_ReadStrptrMaybe).
export function ReadMsgfield(line: string): Msgfield | null {
  const tup = ReadTuple(line);
  const name = tup.get("fldtype");
  const fldtype = name === "" ? 0 : (FldtypeEnum as unknown as Record<string, number>)[name];
  const nums = ["offset", "width", "aux"].map((k) => ReadNum(tup.get(k), true));
  const ok = tup.head === "gendb.msgfield" && typeof fldtype === "number" && nums.every((v) => v !== null);
  return ok
    ? { msgfield: tup.get("msgfield"), fldtype, arg: tup.get("arg"), offset: nums[0]!, width: nums[1]!, aux: nums[2]! }
    : null;
}

// The first row of the openacr layout TEXT, with why it cannot lay out an app's
// message of ctype NAME, or with "" when it can (lib_x2prot::OpenacrMsgMaybe).
export function OpenacrMsgMaybe(name: string, text: string): [Msg | null, string] {
  const msg = ReadMsg(GetOpenacrFirstRow(text));
  let why = "";
  if (msg === null) {
    why = "the layout's first row is no gendb.msg row";
  } else if (msg.ctype !== name) {
    why = `the layout's first row lays out ${msg.ctype}, not ${name}`;
  } else if (msg.payloadhdr !== "ams.MsgHeader") {
    why = `${msg.ctype} is framed by ${msg.payloadhdr}, and a body is framed by ams.MsgHeader`;
  } else if (msg.len < HDR_LEN) {
    why = `${msg.ctype} is ${msg.len} bytes, shorter than its own header`;
  } else if (msg.type === 0 || msg.type >= Appmsg_type_Enum.first) {
    why = `${msg.ctype} has type ${msg.type}, and an app's own type lies between 1 and ${Appmsg_type_Enum.first - 1}, below the cluster's range`;
  }
  return [msg, why];
}

// Why the field ROW of the openacr layout of MSG lies outside the message, or
// "" when it lies inside (lib_x2prot::OpenacrFieldMaybe).  A computed field
// (cppfunc) occupies no bytes, so it passes, and a read reads it as absent.
export function OpenacrFieldMaybe(msg: Msg, row: Msgfield): string {
  const [hdr, len] = [HDR_LEN, msg.len];
  const varlen = row.fldtype === FldtypeEnum.varlen || row.fldtype === FldtypeEnum.varlen2;
  const computed = row.fldtype === FldtypeEnum.cppfunc;
  const endfldOk =
    (row.width === 0 || (row.width >= hdr && row.width + 4 <= len)) &&
    (row.fldtype !== FldtypeEnum.varlen2 || (row.aux >= hdr && row.aux + 4 <= len));
  let ret = "";
  if (computed) {
    // no bytes to place
  } else if (varlen && (row.offset !== len || !endfldOk)) {
    ret = `${row.msgfield} is a varlen at offset ${row.offset} ended by fields at ${row.width} and ${row.aux}, outside the ${len} fixed bytes of ${msg.ctype}`;
  } else if (!varlen && (row.offset < hdr || row.width < 0 || row.offset + row.width > len)) {
    ret = `${row.msgfield} spans bytes ${row.offset} to ${row.offset + row.width}, outside bytes ${hdr} to ${len} of ${msg.ctype}`;
  }
  return ret;
}

// The first row of the openacr layout TEXT, with why the layout cannot lay out
// an app's message of ctype NAME, or with "" when it can
// (lib_x2prot::OpenacrLayoutMaybe): its gendb.msg row frames the message by
// ams.MsgHeader (OpenacrMsgMaybe), every later row is a gendb.msgfield row of
// that ctype, and every field lies inside the message (OpenacrFieldMaybe).
// The schema loader loads a layout by the same rules.
export function OpenacrLayoutMaybe(name: string, text: string): [Msg | null, string] {
  const [msg, why] = OpenacrMsgMaybe(name, text);
  let ret = why;
  for (const line of text.split("\n").slice(1)) {
    const row = ret === "" && line !== "" ? ReadMsgfield(line) : null;
    if (ret !== "" || line === "") {
      // past the first refusal, or an empty line
    } else if (row === null) {
      ret = "a row after the first is no gendb.msgfield row";
    } else if (MsgfieldMsg(row) !== msg!.ctype) {
      ret = `the row of ${row.msgfield} lays out another ctype than ${msg!.ctype}`;
    } else {
      ret = OpenacrFieldMaybe(msg!, row);
    }
  }
  return [msg, ret];
}

// A field of an app's message as a read takes it: its layout row and the
// cluster's type number of the messages it is read from
// (lib_x2prot::OpenacrFieldFill).
export interface Indexfld extends Msgfield {
  msgtype: number;
}

// The key on /sys/schema of the record of the type number TYP: appmsg/<type>
// (lib_x2prot::GetAppmsgKey).
export function GetAppmsgKey(typ: number): string {
  return `appmsg/${typ}`;
}

// The id a reader files the /sys/schema record of the type number TYP under
// (lib_x2prot::GetAppmsgSchemaId).
export function GetAppmsgSchemaId(typ: number): Uint8Array {
  return GetSchemaId(0, "appmsg", GetAppmsgKey(typ));
}

// The id KEY names in decimal, or null (lib_x2prot::DecimalIdMaybe).
export function DecimalIdMaybe(key: string): bigint | null {
  const ok = key.length > 0 && key.length <= 20 && (key[0] !== "0" || key.length === 1) && /^\d+$/.test(key);
  const v = ok ? BigInt(key) : null;
  return v !== null && v <= 0xffffffffffffffffn ? v : null;
}

// The type number KEY names as appmsg/<type>, or null
// (lib_x2prot::AppmsgKeyMaybe).
export function AppmsgKeyMaybe(key: string): number | null {
  const v = key.startsWith("appmsg/") ? DecimalIdMaybe(key.slice("appmsg/".length)) : null;
  return v !== null && v <= 0xffffffffn ? Number(v) : null;
}

// The type number TEXT holds, an x2db.appmsg row's type as the C++ code prints
// it: the name of an x2db.Appmsg type constant, or the number in decimal; 0 for
// any other text.
export function ReadAppmsgType(text: string): number {
  const named = (Appmsg_type_Enum as unknown as Record<string, number>)[text];
  const v = typeof named === "number" ? named : /^\d+$/.test(text) ? Number(text) : 0;
  return v <= 0xffffffff ? v : 0;
}

// The length of MSG as its header gives it, cut to the bytes MSG holds.
function MsgLen(msg: Uint8Array): number {
  return msg.length < HDR_LEN ? 0 : Math.min(new DataView(msg.buffer, msg.byteOffset).getUint32(4, true), msg.length);
}

// The type of MSG, or null when it holds no header.
function MsgType(msg: Uint8Array): number | null {
  return msg.length < HDR_LEN ? null : new DataView(msg.buffer, msg.byteOffset).getUint32(0, true);
}

// Whether FLD reads an unsigned integer (lib_x2prot::IndexfldIntQ).
export function IndexfldIntQ(fld: Indexfld): boolean {
  const fixed = fld.fldtype === FldtypeEnum.fixed || fld.fldtype === FldtypeEnum.fixed_be;
  return fixed && ["u8", "u16", "u32", "u64"].includes(fld.arg) && fld.width >= 1 && fld.width <= 8;
}

// Whether FLD reads a string of bytes (lib_x2prot::IndexfldBytesQ).
export function IndexfldBytesQ(fld: Indexfld): boolean {
  const t = fld.fldtype;
  const layout = [FldtypeEnum.fixed, FldtypeEnum.rpascal, FldtypeEnum.rightpad, FldtypeEnum.leftpad, FldtypeEnum.varlen, FldtypeEnum.varlen2].includes(t);
  const computed = t === FldtypeEnum.cppfunc && fld.msgfield === "x2.SsimMsg/pkey";
  const varlen = t === FldtypeEnum.varlen || t === FldtypeEnum.varlen2;
  return (fld.arg === "char" && layout) || (fld.arg === "u8" && varlen) || computed;
}

// The unsigned integer the field FLD holds in the message bytes MSG, or null
// when MSG is not of the field's type or the field reaches past it
// (lib_x2prot::IndexfldIdMaybe).
export function IndexfldIdMaybe(fld: Indexfld, msg: Uint8Array): bigint | null {
  const ok = MsgType(msg) === fld.msgtype && IndexfldIntQ(fld) && fld.offset >= 0 && fld.offset + fld.width <= MsgLen(msg);
  if (!ok) {
    return null;
  }
  let ret = 0n;
  for (let i = 0; i < fld.width; i++) {
    const b = BigInt(msg[fld.offset + i]);
    ret = fld.fldtype === FldtypeEnum.fixed_be ? (ret << 8n) | b : ret | (b << BigInt(8 * i));
  }
  return ret;
}

// The u32 at byte OFF of MSG, or null when it reaches past the message.
function ReadEndfld(msg: Uint8Array, off: number): number | null {
  return off >= 0 && off + 4 <= MsgLen(msg) ? new DataView(msg.buffer, msg.byteOffset).getUint32(off, true) : null;
}

// The bytes of the field FLD in the message bytes MSG, or null when MSG is not
// of the field's type or does not hold it (lib_x2prot::IndexfldKeyMaybe).  An
// unsigned integer field is its value as eight bytes, most significant first.
// The computed field x2.SsimMsg/pkey is no field of an app's message.
export function IndexfldKeyMaybe(fld: Indexfld, msg: Uint8Array): Uint8Array | null {
  const n = MsgLen(msg);
  if (n < HDR_LEN || MsgType(msg) !== fld.msgtype) {
    return null;
  }
  if (IndexfldIntQ(fld)) {
    const v = IndexfldIdMaybe(fld, msg);
    if (v === null) {
      return null;
    }
    const ret = new Uint8Array(8);
    new DataView(ret.buffer).setBigUint64(0, v);
    return ret;
  }
  const t = fld.fldtype;
  let beg = fld.offset;
  let end = fld.offset + fld.width;
  const inside = beg >= 0 && fld.width >= 0 && end <= n;
  let ok = true;
  if (t === FldtypeEnum.cppfunc) {
    ok = false;
  } else if (t === FldtypeEnum.varlen || t === FldtypeEnum.varlen2) {
    const begoff = fld.width !== 0 ? ReadEndfld(msg, fld.width) : 0;
    const endoff = t === FldtypeEnum.varlen2 ? ReadEndfld(msg, fld.aux) : 0;
    ok = begoff !== null && endoff !== null;
    if (ok) {
      beg = fld.offset + begoff!;
      end = t === FldtypeEnum.varlen ? n : fld.offset + endoff!;
    }
  } else if (t === FldtypeEnum.rpascal) {
    ok = fld.width > 0 && inside;
    end = ok ? beg + Math.min(msg[end - 1], fld.width - 1) : beg;
  } else if (t === FldtypeEnum.rightpad) {
    ok = inside;
    while (ok && end > beg && msg[end - 1] === (fld.aux & 0xff)) {
      end--;
    }
  } else if (t === FldtypeEnum.leftpad) {
    ok = inside;
    while (ok && beg < end && msg[beg] === (fld.aux & 0xff)) {
      beg++;
    }
  } else {
    // a fixed array of char reads to its first NUL
    ok = t === FldtypeEnum.fixed && fld.arg === "char" && inside;
    const nul = ok ? msg.subarray(beg, end).indexOf(0) : -1;
    end = nul >= 0 ? beg + nul : end;
  }
  ok = ok && beg >= 0 && beg <= end && end <= n;
  return ok ? msg.slice(beg, end) : null;
}

// The port of cpp/lib_x2prot/msgrange.cpp: the stream address
// `<path>[@<range>][:<index>][<key>]...`, its position range after `@`, and its
// key part in brackets.  Each function translates the C++ function of the same
// name, in the same order, and works on the generated x2.Keyspec, x2.Seqexpr
// and x2.Msgrange.  The x2read of ts/x2cli and the streams widget of ts/x2ui
// split and resolve addresses with it.  The grammar is in
// txt/exe/x2read/README.md.
//
// C++ holds a key as bytes, and the generated x2.Keyspec types a key as a
// string, so a key here is its UTF-8 text.  An escape in a bracket decodes to
// one byte, and the bytes are read as UTF-8.  A byte that is no part of a UTF-8
// character decodes to U+FFFD.  KeyEncode writes each character as its UTF-8
// bytes, and escapes control characters, `%` and `]`.  Keys sort by their UTF-8
// bytes, which is the order of their code points.  So where C++ drops trailing
// 0xff bytes and raises the last byte, KeyPrefixEnd drops trailing U+10FFFF and
// raises the last code point, past the surrogates.  KeyRangePrefix compares
// keys by their UTF-8 bytes.
//
// A C++ function that returns a bool and fills out-parameters returns an object
// here, which holds the bool as OK beside each out-parameter.  The object holds
// the partial results when OK is false, as the C++ out-parameters do.
const HEX = "0123456789ABCDEF";
const INT64_MAX = (BigInt(1) << BigInt(63)) - BigInt(1);
const INT64_MIN = -(BigInt(1) << BigInt(63));
const INT32_MAX = BigInt(2147483647);
const INT32_MIN = BigInt(-2147483648);

// The first N characters of S, or all of S when N is negative or past its end,
// as algo::ch_FirstN reads N unsigned.
function ChFirstN(s: string, n: number): string {
  return n < 0 || n > s.length ? s : s.slice(0, n);
}

// S from its character N on, or nothing when N is negative or past its end, as
// algo::ch_RestFrom reads N unsigned.
function ChRestFrom(s: string, n: number): string {
  return n < 0 || n > s.length ? "" : s.slice(n);
}

// The greater of A and B, as i64_Max is.
function I64Max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

// TRUE when key A sorts before key B by their UTF-8 bytes, as algo::strptr_Lt
// sorts the bytes of two C++ keys.
function KeyLt(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  const n = Math.min(x.length, y.length);
  let i = 0;
  while (i < n && x[i] === y[i]) {
    i++;
  }
  return i < n ? x[i] < y[i] : x.length < y.length;
}

// A new x2.Keyspec that names no keys, as x2::Keyspec() is.  The generated
// type is an interface, which has no constructor.
function NewKeyspec(): x2.Keyspec {
  return { keyed: false, index: "", beg: "", prefix: false, end: "", range: false, hist: false, histrange: "" };
}

// Split INPUT, `stream@range`, at its first `@` into NAME and RANGE.  An INPUT
// with no `@` is NAME alone, and its RANGE is empty.  An INPUT that ends in `@`
// has an empty RANGE too.  A caller treats a bare `@` as malformed; this
// function only splits.
export function SplitStreamSpec(input: string): { name: string; range: string } {
  const at = input.indexOf("@");
  const name = at < 0 ? input : input.slice(0, at);
  const range = at < 0 ? "" : input.slice(at + 1);
  return { name, range };
}

// Decode INPUT, the text of a bracket in a key address, into the key KEY, and
// set OK false when INPUT holds a malformed escape.  A bracket writes each byte
// of a key as itself or as `%` and two hex digits, so `%5D` is a `]` and `%25`
// a `%`.  A `%` with nothing after it ends a prefix: it sets PREFIX and adds no
// byte.  A `%` followed by anything but two hex digits is malformed, and KEY
// then holds the bytes decoded before it.
export function KeyDecodeMaybe(input: string): { ok: boolean; key: string; prefix: boolean } {
  let ok = true;
  let prefix = false;
  const out: number[] = [];
  let i = 0;
  while (ok && i < input.length) {
    const c = input[i];
    const escape = c === "%" && i + 2 < input.length && /^[0-9A-Fa-f]{2}$/.test(input.slice(i + 1, i + 3));
    if (c !== "%") {
      // one character, a surrogate pair whole, as its UTF-8 bytes
      const ch = String.fromCodePoint(input.codePointAt(i) ?? 0);
      out.push(...enc.encode(ch));
      i += ch.length;
    } else if (i === input.length - 1) {
      prefix = true;
      i++;
    } else if (escape) {
      out.push(parseInt(input.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      ok = false;
    }
  }
  const key = new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(out));
  return { ok, key, prefix };
}

// Return KEY in the form a bracket of a key address holds it, the inverse of
// KeyDecodeMaybe: `%`, `]` and every control character are written as `%` and
// two hex digits, and every other character as itself.  C++ appends to an
// out-parameter, and this returns the text.
export function KeyEncode(key: string): string {
  let out = "";
  for (const c of key) {
    const b = c.codePointAt(0) ?? 0;
    if (c === "%" || c === "]" || b < 0x20 || b === 0x7f) {
      out += "%";
      out += HEX[b >> 4];
      out += HEX[b & 15];
    } else {
      out += c;
    }
  }
  return out;
}

// Return the first key past every key that starts with PREFIX, the end of the
// key range a prefix names, or an empty key, an open end, when no key follows
// them all.  Keys sort by their code points, so the end is PREFIX with its
// trailing U+10FFFF dropped and its last code point raised by one, past the
// surrogates.  An empty prefix, or one of U+10FFFF alone, starts every key to
// the last.
export function KeyPrefixEnd(prefix: string): string {
  const chars = Array.from(prefix);
  let n = chars.length;
  while (n > 0 && chars[n - 1].codePointAt(0) === 0x10ffff) {
    n--;
  }
  let ret = "";
  if (n > 0) {
    const last = (chars[n - 1].codePointAt(0) ?? 0) + 1;
    ret += chars.slice(0, n - 1).join("");
    ret += String.fromCodePoint(last >= 0xd800 && last <= 0xdfff ? 0xe000 : last);
  }
  return ret;
}

// Return the longest prefix of LO that every key from LO up to HI, HI
// excluded, starts with: the key address that names every key of the range.
// An empty HI is an open end.  A prefix p covers the range when HI is at most
// KeyPrefixEnd(p), the first key past every key p starts.  So the range a
// prefix read [p%] asks for gives p back, and a range of keys with nothing in
// common gives the empty prefix, every key of the index.
export function KeyRangePrefix(lo: string, hi: string): string {
  const chars = Array.from(lo);
  let n = chars.length;
  let covered = false;
  while (!covered) {
    const end = KeyPrefixEnd(chars.slice(0, n).join(""));
    covered = n === 0 || end.length === 0 || (hi.length > 0 && !KeyLt(end, hi));
    if (!covered) {
      n--;
    }
  }
  return chars.slice(0, n).join("");
}

// Split SPEC, a stream address, into NAME, the path it names, RANGE, the
// position range after its `@`, and KEYSPEC, the keys it names, and set OK
// false when its key part is malformed.  The grammar is
//
//     <path>[@<range>]
//     <path>[@<range>][:<index>][<key>]
//     <path>[@<range>][:<index>][<prefix>%]
//     <path>[@<range>][:<index>][<beg>]..[<end>]
//     <path>[@<range>][:<index>][<key>|<prefix>%]@<histrange>
//
// A path holds none of `@`, `:` and `[`, so the first of them ends it, and a
// range holds neither `:` nor `[`, so the first of those ends the range.  A
// range ahead of a key part comes back with the rest of the address, and every reader
// refuses it, since a key names no position.  A bracket runs to the
// first `]` after its `[` and holds one key, encoded (KeyDecodeMaybe), so it
// may hold `..`, `@` and `:` as they are and a `]` or a `%` escaped.  A bracket
// ending in `%` names every key that starts with what stands before the `%`,
// and an empty bracket is the prefix of every key.  Around `..` the two
// brackets bound a range, an empty one an open end, and neither may be a
// prefix.  An @ after the key part names positions of each key's history, the
// way an @ after a path names positions of a stream, so `s[k]@-10..` is the
// key's last ten values and `s:index[5]@-10..` the last ten records of id 5.
// An address with no bracket names no keys, and an index named with no bracket
// is malformed.
export function SplitKeyAddr(spec: string): { ok: boolean; name: string; range: string; keyspec: x2.Keyspec } {
  let endPath = spec.length;
  for (let i = spec.length - 1; i >= 0; i--) {
    const c = spec[i];
    if (c === "@" || c === ":" || c === "[") {
      endPath = i;
    }
  }
  const name = ChFirstN(spec, endPath);
  let range = "";
  const keyspec = NewKeyspec();
  let rest = ChRestFrom(spec, endPath);
  let ok = true;
  if (rest.charAt(0) === "@") {
    let endRange = rest.length;
    for (let i = rest.length - 1; i >= 1; i--) {
      if (rest[i] === ":" || rest[i] === "[") {
        endRange = i;
      }
    }
    range = ChFirstN(ChRestFrom(rest, 1), endRange - 1);
    rest = ChRestFrom(rest, endRange);
  }
  if (rest.length > 0) {
    if (rest.charAt(0) === ":") {
      const open = rest.indexOf("[");
      ok = open > 1;
      keyspec.index = ChFirstN(ChRestFrom(rest, 1), open - 1);
      rest = ok ? ChRestFrom(rest, open) : "";
    }
    let close = ok ? rest.indexOf("]") : -1;
    ok = ok && rest.charAt(0) === "[" && close > 0;
    if (ok) {
      const beg = ChFirstN(ChRestFrom(rest, 1), close - 1);
      keyspec.keyed = true;
      const dec = KeyDecodeMaybe(beg);
      keyspec.beg = dec.key;
      keyspec.prefix = dec.prefix;
      ok = dec.ok;
      rest = ChRestFrom(rest, close + 1);
      keyspec.range = rest.startsWith("..");
      keyspec.hist = !keyspec.range && rest.charAt(0) === "@";
      keyspec.histrange = keyspec.hist ? ChRestFrom(rest, 1) : "";
      rest = keyspec.range ? ChRestFrom(rest, 2) : keyspec.hist ? "" : rest;
      ok = ok && !(keyspec.range && keyspec.prefix);
      keyspec.prefix = keyspec.prefix || (beg.length === 0 && !keyspec.range);
    }
    if (ok && rest.length > 0) {
      let endprefix = false;
      close = rest.indexOf("]");
      ok = keyspec.range && rest.charAt(0) === "[" && close === rest.length - 1;
      if (ok) {
        const dec = KeyDecodeMaybe(ChFirstN(ChRestFrom(rest, 1), close - 1));
        keyspec.end = dec.key;
        endprefix = dec.prefix;
        ok = dec.ok;
      }
      ok = ok && !endprefix;
    }
  }
  return { ok, name, range, keyspec };
}

// Return the address of PATH followed by the key part KEYSPEC states, the
// inverse of SplitKeyAddr: each key encoded (KeyEncode), a prefix closed by
// `%`, and the prefix of every key written `[]`.
export function KeyAddrStr(path: string, keyspec: x2.Keyspec): string {
  let ret = path;
  if (keyspec.index.length > 0) {
    ret += ":" + keyspec.index;
  }
  if (keyspec.keyed) {
    ret += "[";
    ret += KeyEncode(keyspec.beg);
    ret += keyspec.prefix && keyspec.beg.length > 0 ? "%]" : "]";
  }
  if (keyspec.range) {
    ret += "..";
  }
  if (keyspec.range && keyspec.end.length > 0) {
    ret += "[";
    ret += KeyEncode(keyspec.end);
    ret += "]";
  }
  if (keyspec.hist) {
    ret += "@" + keyspec.histrange;
  }
  return ret;
}

// Return the address of the keys of the stream PATH named by KEY: every key
// that starts with KEY when PREFIX is set, and KEY alone when it is clear, with
// KEY encoded (KeyAddrStr).  With FOLLOW the address follows those keys (`@..`),
// and without it reads each one's newest record once.
export function MakeKeyAddr(path: string, key: string, prefix: boolean, follow: boolean): string {
  const keyspec = NewKeyspec();
  keyspec.keyed = true;
  keyspec.beg = key;
  keyspec.prefix = prefix;
  keyspec.hist = follow;
  keyspec.histrange = follow ? ".." : "";
  return KeyAddrStr(path, keyspec);
}

// Turn KEYSPEC, a key address, into the key range a reader asks for, in place.
// One key is a range whose two ends are that key, which the committer reads by
// the index's own rule, cut to the index's width or taken as an id; the reader
// does not know which the index takes.  A prefix is the range from the prefix
// to the first key past every key it starts (KeyPrefixEnd), so the empty prefix
// is the open range of every key the index holds.  A key's history stays a read
// of that one key.
export function KeyAddrRange(keyspec: x2.Keyspec): void {
  const point = keyspec.keyed && !keyspec.range && !keyspec.hist && !keyspec.prefix;
  const prefix = keyspec.keyed && !keyspec.hist && keyspec.prefix;
  if (point) {
    keyspec.end = keyspec.beg;
  }
  if (prefix) {
    keyspec.end = KeyPrefixEnd(keyspec.beg);
    keyspec.prefix = false;
  }
  keyspec.range = keyspec.keyed && !keyspec.hist;
}

// Read INPUT, a decimal number, and return VALUE, the number, and OK, whether
// INPUT holds one whose value is at most MAX.  INPUT holds digits alone, so an
// empty text, a sign, a space, a hex form or any character after the digits
// makes it malformed, and so does a value past MAX.  A range names a position
// in decimal, and a reader that took `1x` as 1 or `1..2..3` as 1..2 would read
// a range nobody wrote.
function ReadDecimalMaybe(input: string, max: bigint): { ok: boolean; value: bigint } {
  let ok = input.length > 0;
  let value = BigInt(0);
  for (let i = 0; ok && i < input.length; i++) {
    const c = input[i];
    const digit = BigInt(c.charCodeAt(0) - 48);
    ok = c >= "0" && c <= "9" && value <= (max - digit) / BigInt(10);
    if (ok) {
      value = value * BigInt(10) + digit;
    }
  }
  return { ok, value };
}

// Return A plus B, held at INT64_MAX or INT64_MIN where the sum would pass it.
// A position near either end of the i64 range, `inf` taken as one message or a
// base of INT64_MAX with an offset, then resolves to the end it reached.
function AddClamp(a: bigint, b: bigint): bigint {
  let ret = BigInt(0);
  if (b > BigInt(0) && a > INT64_MAX - b) {
    ret = INT64_MAX;
  } else if (b < BigInt(0) && a < INT64_MIN - b) {
    ret = INT64_MIN;
  } else {
    ret = a + b;
  }
  return ret;
}

// Parse INPUT, one endpoint of a position range, into the x2.Seqexpr SEQEXPR,
// and return OK, whether INPUT is one.  The forms are
//    <integer>                     absolute: symbol=abs, base=N, off=0
//    -<integer>                    eof-relative shorthand: symbol=eof, off=-N
//    eof | inf                     symbol=eof or inf, base=0, off=0
//    eof('+'|'-')<integer>         symbol=eof, off=+N or -N
//    inf('+'|'-')<integer>         refused: inf takes no offset
//    <integer>('+'|'-')<integer>   symbol=abs, base=N, off=+M or -M
// An <integer> is decimal digits alone (ReadDecimalMaybe).  A base reaches
// INT64_MAX and an offset the range of an i32, so `eof-2147483648` reads and
// `eof+2147483648` is refused.  At most one '+' or '-' follows the optional
// leading '-' of the eof shorthand.  INPUT is refused when it is empty, holds a
// character past a number, holds a number past its range, or takes any other
// form.
export function Seqexpr_ParseStr(input: string): { ok: boolean; seqexpr: x2.Seqexpr } {
  let ok = input.length > 0;
  const out = new x2.Seqexpr();
  out.symbol = x2.Seqexpr_symbol_Enum.abs;
  out.base = BigInt(0);
  out.off = 0;
  const leadingNeg = ok && input[0] === "-";
  if (leadingNeg) {
    const num = ReadDecimalMaybe(ChRestFrom(input, 1), -INT32_MIN);
    ok = num.ok;
    if (ok) {
      out.symbol = x2.Seqexpr_symbol_Enum.eof;
      out.off = Number(-num.value);
    }
  } else {
    // Find the operator that splits <prefix> [ ('+'|'-') <offset> ].  Skip
    // position 0, so a leading sign, handled above, does not count, and scan
    // forward for the first '+' or '-'.
    let op = -1;
    for (let i = 0; ok && i < input.length; i++) {
      const c = input[i];
      if (i > 0 && (c === "+" || c === "-")) {
        op = i;
        i = input.length; // the loop's test ends it
      }
    }
    const prefix = op >= 0 ? ChFirstN(input, op) : input;
    const offstr = op >= 0 ? ChRestFrom(input, op + 1) : "";
    if (prefix === "eof") {
      out.symbol = x2.Seqexpr_symbol_Enum.eof;
    } else if (prefix === "inf") {
      out.symbol = x2.Seqexpr_symbol_Enum.inf;
    } else {
      const num = ReadDecimalMaybe(prefix, INT64_MAX);
      ok = ok && num.ok;
      if (ok) {
        out.symbol = x2.Seqexpr_symbol_Enum.abs;
        out.base = num.value;
      }
    }
    // Apply the offset if one was found.
    if (ok && op >= 0) {
      const neg = input[op] === "-";
      const num = ReadDecimalMaybe(offstr, neg ? -INT32_MIN : INT32_MAX);
      ok = num.ok;
      ok = ok && out.symbol !== x2.Seqexpr_symbol_Enum.inf;
      if (ok) {
        out.off = Number(neg ? -num.value : num.value);
      }
    }
  }
  return { ok, seqexpr: out };
}

// Parse an x2.Msgrange, MSGRANGE, from INPUT, and return OK, whether INPUT is
// one.  The grammar, which txt/exe/x2read/README.md documents for the reader:
//    ""              the whole stream, [open, eof)
//    <seq>           the single message at seq
//    <seq>..         [seq, inf), a follow
//    ..<seq>         [open, seq)
//    <seq>..<seq>    [a, b)
// A range that states no left endpoint leaves it at the `open` symbol, which
// resolves to the position the open answered with: zero for an ordinary open,
// the checkpoint's position for a reference open.
// The single-dash form `A-B` is no range.  It parses as one Seqexpr with a
// negative offset, so `A-B` is the single message at seq A-B.
export function Msgrange_ParseStr(input: string): { ok: boolean; msgrange: x2.Msgrange } {
  const out = new x2.Msgrange();
  out.beg.symbol = x2.Seqexpr_symbol_Enum.open;
  out.beg.base = BigInt(0);
  out.beg.off = 0;
  out.end.symbol = x2.Seqexpr_symbol_Enum.abs;
  out.end.base = BigInt(0);
  out.end.off = 0;
  out.follow = false;
  out.single = false;
  let ok = true;
  if (input.length === 0) {
    // the empty range is [open, eof): keep the defaults, and set end to eof
    out.end.symbol = x2.Seqexpr_symbol_Enum.eof;
  } else {
    // Find the `..` separator.
    let sep = -1;
    for (let i = 0; i + 1 < input.length; i++) {
      if (input[i] === "." && input[i + 1] === ".") {
        sep = i;
        i = input.length; // the loop's test ends it
      }
    }
    if (sep < 0) {
      // the single-message form
      const parse = Seqexpr_ParseStr(input);
      ok = parse.ok;
      out.beg = parse.seqexpr;
      out.single = ok;
    } else {
      const left = ChFirstN(input, sep);
      const right = ChRestFrom(input, sep + 2);
      // the left endpoint
      if (left.length > 0) {
        const parse = Seqexpr_ParseStr(left);
        ok = parse.ok;
        out.beg = parse.seqexpr;
      }
      // The right endpoint.  An empty one is an open end, a follow, and so is
      // `inf`, a synonym kept for command lines that wrote -end:inf.
      if (!ok) {
        // the left endpoint is malformed
      } else if (right.length === 0) {
        out.follow = true;
        out.end.symbol = x2.Seqexpr_symbol_Enum.inf;
      } else {
        const parse = Seqexpr_ParseStr(right);
        ok = parse.ok;
        out.end = parse.seqexpr;
        out.follow = ok && out.end.symbol === x2.Seqexpr_symbol_Enum.inf;
      }
    }
  }
  return { ok, msgrange: out };
}

// Return the position the endpoint E names, given CURRENT_EOF and OPEN_BEG.
// `inf` is INT64_MAX, `eof` and its offset is CURRENT_EOF plus the offset, and
// `open` and its offset is OPEN_BEG plus the offset, each sum held inside the
// i64 range (AddClamp).  The floor of 0 is the job of Msgrange_Resolve, since it
// depends on which endpoint E is.
function ResolveSeqexpr(e: x2.Seqexpr, currentEof: bigint, openBeg: bigint): bigint {
  let ret = BigInt(0);
  if (e.symbol === x2.Seqexpr_symbol_Enum.abs) {
    ret = AddClamp(e.base, BigInt(e.off));
  } else if (e.symbol === x2.Seqexpr_symbol_Enum.eof) {
    ret = AddClamp(currentEof, BigInt(e.off));
  } else if (e.symbol === x2.Seqexpr_symbol_Enum.open) {
    ret = AddClamp(openBeg, BigInt(e.off));
  } else {
    ret = INT64_MAX;
  }
  return ret;
}

// Resolve the symbolic endpoints of R to the absolute positions [BEG, END),
// given CURRENT_EOF, the stream's current end, and OPEN_BEG, the position that
// the open that matched the stream says to start at.  C++ fills BEG_SEQ and
// END_SEQ, and this returns them as BEG and END.
//
// OPEN_BEG is what makes a resume work through the same range grammar every
// other read uses.  A reader that names a group's reference (`/cut/x/cut^`)
// states no left endpoint of its own, because the checkpoint states it, and the
// open-ack carries the component's position per stream.  So an unstated left
// endpoint resolves to OPEN_BEG.  An ordinary open says nothing about a
// position and answers zero, so it resolves the endpoint to the beginning of
// the stream.
//
// A position below zero clamps to zero.  A single message ends at BEG+1, held
// at INT64_MAX.  A follow ends at INT64_MAX, which tells the caller that the
// range has no upper bound.
export function Msgrange_Resolve(r: x2.Msgrange, currentEof: bigint, openBeg: bigint): { beg: bigint; end: bigint } {
  let beg = ResolveSeqexpr(r.beg, currentEof, openBeg);
  let end = BigInt(0);
  if (beg < BigInt(0)) {
    beg = BigInt(0);
  }
  if (r.single) {
    end = AddClamp(beg, BigInt(1));
  } else if (r.follow) {
    end = INT64_MAX;
  } else {
    end = ResolveSeqexpr(r.end, currentEof, openBeg);
    if (end < BigInt(0)) {
      end = BigInt(0);
    }
  }
  return { beg, end };
}

// TRUE when KEYSPEC follows its key or prefix: its window after the key part
// is `..`, open at both ends, as in `s[k]@..` and `s[p%]@..`.  A follow reads
// each key's newest value and then each newer value as it lands, and never
// ends.  Every other window reads the key's history once: `s[k]@-10..` its last
// ten values, `s[k]@..eof` every value it holds.
export function KeyFollowQ(keyspec: x2.Keyspec): boolean {
  const parse = Msgrange_ParseStr(keyspec.histrange);
  return keyspec.hist && parse.ok && parse.msgrange.follow && parse.msgrange.beg.symbol === x2.Seqexpr_symbol_Enum.open;
}

// Return LASTN, START and END, the window of a key's history that RANGE
// names, in the form an index-record read takes them, and OK, whether RANGE
// names one: the newest LASTN entries, or the whole history when it is 0, from
// index seq START on and before END, or to the end when END is 0.  An empty
// RANGE is every value; `N` is the one at N, `N..M` those from N up to M, `..M`
// those before M, `-N..` and `eof-N..` the newest N, and `eof-1` the newest.  A
// range whose end the history's own eof decides elsewhere, such as
// `eof-5..eof-2`, needs the eof the reader does not have, and is refused, as is
// one that follows the history past its end.  A window `N..M` whose end is at or
// before its start names nothing, and is refused too: an end of 0 would
// otherwise read as the open end it means on the wire, so `@..0` would read
// every value.
export function KeyHistWindowMaybe(range: string): { ok: boolean; lastn: bigint; start: bigint; end: bigint } {
  const parse = Msgrange_ParseStr(range);
  const r = parse.msgrange;
  let ok = range.length === 0 || parse.ok;
  const begAbs = r.beg.symbol === x2.Seqexpr_symbol_Enum.abs;
  const begEof = r.beg.symbol === x2.Seqexpr_symbol_Enum.eof;
  const begOpen = r.beg.symbol === x2.Seqexpr_symbol_Enum.open;
  const endAbs = r.end.symbol === x2.Seqexpr_symbol_Enum.abs;
  const endOpen =
    r.end.symbol === x2.Seqexpr_symbol_Enum.inf || (r.end.symbol === x2.Seqexpr_symbol_Enum.eof && r.end.off === 0);
  const begAbsSeq = I64Max(BigInt(0), AddClamp(r.beg.base, BigInt(r.beg.off)));
  let lastn = BigInt(0);
  let start = BigInt(0);
  let end = BigInt(0);
  if (!ok || range.length === 0) {
    // malformed, or every value
  } else if (r.single && begAbs) {
    start = begAbsSeq;
    end = AddClamp(begAbsSeq, BigInt(1));
  } else if (r.single && begEof) {
    ok = r.beg.off === -1;
    lastn = ok ? BigInt(1) : BigInt(0);
  } else if (r.single) {
    ok = false;
  } else if (begEof) {
    ok = r.beg.off < 0 && endOpen;
    lastn = ok ? -BigInt(r.beg.off) : BigInt(0);
  } else if (begAbs || begOpen) {
    start = begAbs ? begAbsSeq : BigInt(0);
    end = endAbs ? I64Max(BigInt(0), AddClamp(r.end.base, BigInt(r.end.off))) : BigInt(0);
    ok = endOpen || (endAbs && end > start);
  } else {
    ok = false;
  }
  return { ok, lastn, start, end };
}

// The functions below have no C++ counterpart.  x2ui asks them of an address.

// TRUE when INPUT states no left endpoint -- an empty range, `..`, or `..N` --
// so the read begins wherever the open begins.
//
// The parsed record answers the same question for a range that parses: its
// left endpoint is at the `open` symbol.
export function OpenbegQ(input: string): boolean {
  const text = input.trim();
  return text === "" || text.startsWith("..");
}

// TRUE when R names a position the stream itself decides -- `eof`, or the open
// end of a follow -- rather than one fixed at the moment it was written.
//
// The distinction is what a display needs to know to keep itself current. `@42`
// is one message for as long as the stream exists, so it is read once; `@eof-1`
// is a different message every time something is appended, so a display showing
// it has to ask again. Neither can be told from the other once the range has
// been resolved to a pair of sequence numbers, which is why this asks the
// expression and not its answer.  A display's open is an ordinary one, which
// answers zero, so a left endpoint at the `open` symbol is fixed too.
export function SymbolicQ(r: x2.Msgrange): boolean {
  const fixed = (e: x2.Seqexpr) => e.symbol === x2.Seqexpr_symbol_Enum.abs || e.symbol === x2.Seqexpr_symbol_Enum.open;
  return !fixed(r.beg) || (!r.single && !fixed(r.end));
}
