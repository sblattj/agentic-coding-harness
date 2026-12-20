// The cheap first check: a model must send back a random code. With a picture
// attached to the run the code exists only as pixels, so a host that cannot
// see pictures cannot pass.
import { randomInt } from "node:crypto";
import { deflateSync } from "node:zlib";

export const CHECK_PICTURE = "check.png";
/** 0 and 1 are left out: they are easy to read as letters. */
const GLYPHS: Record<string, string[]> = {
  2: ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};
const SCALE = 16;

export const checkCode = (): string => Array.from({ length: 5 }, () => String(randomInt(2, 10))).join("");

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** Black digits on white, as a grayscale PNG. */
export function codePicture(code: string): Buffer {
  const columns = code.length * 6 + 3;
  const rows = 11;
  const lit = (column: number, row: number): boolean => {
    const at = column - 2;
    return at >= 0 && GLYPHS[code[Math.floor(at / 6)] ?? ""]?.[row - 2]?.[at % 6] === "1";
  };
  const width = columns * SCALE;
  const height = rows * SCALE;
  const pixels = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y += 1) {
    const line = y * (width + 1);
    pixels[line] = 0;
    for (let x = 0; x < width; x += 1) if (lit(Math.floor(x / SCALE), Math.floor(y / SCALE))) pixels[line + 1 + x] = 0;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function checkPrompt(code: string, picture: boolean): string {
  return picture
    ? `Connection check. Look at the picture ${CHECK_PICTURE} in the current folder. Reply with only the digits it shows.`
    : `Connection check. Reply with only these digits: ${code}`;
}

/**
 * The code has to be the reply's only number, spaces between digits allowed.
 * One misread digit passes for a picture: some models that see it well still
 * mix up 8 and 9, and a blind guess gets four of five right about once in 900.
 */
export function checkPassed(reply: string, code: string, picture: boolean): boolean {
  const numbers = reply.replace(/(?<=\d)[\s,-]+(?=\d)/g, "").match(/\d+/g) ?? [];
  const [read] = numbers;
  if (numbers.length !== 1 || read === undefined || read.length !== code.length) return false;
  return [...code].filter((digit, at) => read[at] !== digit).length <= (picture ? 1 : 0);
}
