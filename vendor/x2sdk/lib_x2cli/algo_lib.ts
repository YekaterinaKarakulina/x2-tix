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
// Source: ts/lib_x2cli/algo_lib.ts
//

// The part of the C++ algo_lib that the TypeScript client shares, under its
// rules: an ssim tuple read as algo::Tuple_ReadStrptr reads one, a double
// printed as double_Print prints it, and a uuid printed and read as algo::Uuid
// prints and reads it.  Each rule is the one of
// the Go, Python and Rust ports.  The module holds no socket, clock or timer,
// so the x2cli library may import it.

// An ssim tuple: the head, the value of its first word, and the name:value
// attributes after it, in order.
export class Tuple {
  head = "";
  attrs: [string, string][] = [];

  // The value of the first attribute named KEY, or "".
  get(key: string): string {
    const a = this.attrs.find(([k]) => k === key);
    return a === undefined ? "" : a[1];
  }
}

// The index of the first character of S from I on that is no white space.
function SkipWs(s: string, i: number): number {
  while (i < s.length && " \t\r\n".includes(s[i])) {
    i++;
  }
  return i;
}

// The C escape of S whose first character, the one after the backslash, is at
// I, as algo::UnescapeC reads it: the character it stands for and the index
// after it, or null for an x with no hex digit and a backslash at the end.
function Unescape(s: string, i: number): [string, number] | null {
  const digits = (from: number, max: number, base: number): [string, number] | null => {
    let n = 0;
    let j = from;
    for (; j < s.length && j < from + max; j++) {
      const d = "0123456789abcdef".indexOf(s[j].toLowerCase());
      if (d < 0 || d >= base) {
        break;
      }
      n = n * base + d;
    }
    return j > from ? [String.fromCharCode(n), j] : null;
  };
  const simple: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  let ret: [string, number] | null = null;
  if (i < s.length) {
    const c = s[i];
    if (simple[c] !== undefined) {
      ret = [simple[c], i + 1];
    } else if (c === "x" || c === "X") {
      ret = digits(i + 1, 2, 16);
    } else if (c >= "0" && c <= "7") {
      ret = digits(i, 3, 8);
    } else {
      ret = [c, i + 1];
    }
  }
  return ret;
}

// One word of S at I, as algo::cstring_ReadCmdarg reads it, with the index
// after it.  A quoted word ends at its closing quote, and a backslash inside it
// escapes the next character as in C.  A bare word ends at white space or a
// bracket, and a bare name, which VALUE false asks for, also at a colon.
function ReadWord(s: string, i: number, value: boolean): [string, number] {
  let ret = "";
  if (i < s.length && (s[i] === '"' || s[i] === "'")) {
    const q = s[i];
    i++;
    while (i < s.length) {
      const c = s[i];
      i++;
      if (c === q) {
        return [ret, i];
      } else if (c === "\n" || c === "\r") {
        return [ret, s.length];
      } else if (c === "\\") {
        const e = Unescape(s, i);
        if (e === null) {
          return [ret, s.length];
        }
        ret += e[0];
        i = e[1];
      } else {
        ret += c;
      }
    }
    return [ret, i];
  }
  const stop = value ? "[]{}()\t \r\n" : "[]{}()\t \r\n:";
  let j = i;
  while (j < s.length && !stop.includes(s[j])) {
    j++;
  }
  return [s.slice(i, j), j];
}

// The tuple LINE holds, read as algo::Tuple_ReadStrptr reads one.  Reading
// stops at a # outside a quote and at a word it can not start.
export function ReadTuple(line: string): Tuple {
  const ret = new Tuple();
  let first = true;
  let i = SkipWs(line, 0);
  while (i < line.length && line[i] !== "#") {
    let [value, end] = ReadWord(line, i, false);
    let name = "";
    if (line[end] === ":") {
      name = value;
      [value, end] = ReadWord(line, end + 1, true);
    }
    if (end === i) {
      break;
    }
    if (first) {
      ret.head = value;
    } else {
      ret.attrs.push([name, value]);
    }
    first = false;
    i = SkipWs(line, end);
  }
  return ret;
}

// The 16 bytes V as algo::Uuid_Print prints an algo.Uuid: lowercase hex in the
// groups 8-4-4-4-12, joined by dashes.
export function Uuid(v: Uint8Array): string {
  const h = Array.from(v.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// The 16 bytes TEXT holds as hex, as algo::Uuid_ReadStrptrMaybe reads them: 16
// pairs of hex digits, with a dash allowed before any pair, and nothing after
// the last pair; null for any other text.
export function ReadUuid(text: string): Uint8Array | null {
  const ret = new Uint8Array(16);
  let pos = 0;
  let index = 0;
  let ok = true;
  while (ok && index < 16 && pos < text.length) {
    if (text[pos] === "-") {
      pos++;
    } else {
      const pair = text.slice(pos, pos + 2);
      ok = /^[0-9a-fA-F]{2}$/.test(pair);
      ret[index] = ok ? parseInt(pair, 16) : 0;
      pos += 2;
      index++;
    }
  }
  return ok && index === 16 && pos === text.length ? ret : null;
}

// V as the C++ tools print a double, with C's printf %g: six significant
// digits, trailing zeros dropped, and an exponent for a magnitude below 1e-4 or
// from 1e6 up.
export function Double(v: number): string {
  let ret = String(v);
  if (Number.isFinite(v)) {
    // the exponent of V rounded to six digits picks the form, as in C
    const sci = v.toExponential(5);
    const e = sci.indexOf("e");
    const exp = Number(sci.slice(e + 1));
    if (exp >= -4 && exp < 6) {
      ret = TrimFraction(v.toFixed(5 - exp));
    } else {
      ret = `${TrimFraction(sci.slice(0, e))}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
    }
  }
  return ret;
}

// S, a decimal number, without the trailing zeros of its fraction, and without
// its point when no fraction is left.
function TrimFraction(s: string): string {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}
