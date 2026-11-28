import { describe, expect, it } from "vitest";
import { readTar } from "../src/tar.js";

const BLOCK = 512;

interface HeaderOptions {
  name: string;
  size: number;
  /** Type flag character. Leave out for a header whose type byte is NUL (old tar). */
  type?: string;
  prefix?: string;
}

/** One 512-byte ustar header. readTar does not check the checksum, so none is written. */
function header({ name, size, type, prefix }: HeaderOptions): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  if (type) h.write(type, 156, 1, "ascii");
  if (prefix) h.write(prefix, 345, 155, "utf8");
  return h;
}

/** Pad a payload with NULs up to the next 512-byte boundary. */
function padded(data: Buffer): Buffer {
  const rest = data.length % BLOCK;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(BLOCK - rest)]);
}

/** A header followed by its data blocks. */
function entry(opts: HeaderOptions, data: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([header({ ...opts, size: data.length }), padded(data)]);
}

/** A regular file entry. */
function file(name: string, content: string, extra: Partial<HeaderOptions> = {}): Buffer {
  return entry({ name, size: 0, type: "0", ...extra }, Buffer.from(content, "utf8"));
}

/** The end-of-archive marker: two zero blocks. */
function end(): Buffer {
  return Buffer.alloc(BLOCK * 2);
}

/** A pax record is `<length> <key>=<value>\n`, where length counts the whole record including itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${len}${body}`) !== len) len++;
  return `${len}${body}`;
}

function read(archive: Buffer): { name: string; text: string }[] {
  return [...readTar(archive)].map((e) => ({ name: e.name, text: e.data.toString("utf8") }));
}

describe("readTar", () => {
  it("yields every regular file in order with its contents", () => {
    const archive = Buffer.concat([file("a.txt", "alpha"), file("b.txt", "bravo bravo"), end()]);
    expect(read(archive)).toEqual([
      { name: "a.txt", text: "alpha" },
      { name: "b.txt", text: "bravo bravo" },
    ]);
  });

  it("yields nothing for an empty buffer, a short buffer or an archive with only the end marker", () => {
    expect(read(Buffer.alloc(0))).toEqual([]);
    expect(read(Buffer.alloc(BLOCK - 1, 1))).toEqual([]);
    expect(read(end())).toEqual([]);
  });

  it("strips a leading ./ from names", () => {
    const archive = Buffer.concat([file("./model/tokens.txt", "t"), end()]);
    expect(read(archive).map((e) => e.name)).toEqual(["model/tokens.txt"]);
  });

  it("joins the ustar prefix and name with a slash", () => {
    const archive = Buffer.concat([file("encoder.onnx", "x", { prefix: "sherpa/model" }), end()]);
    expect(read(archive).map((e) => e.name)).toEqual(["sherpa/model/encoder.onnx"]);
  });

  it("returns files whose size is not a multiple of 512 without bleeding into the next entry", () => {
    const long = "x".repeat(700);
    const archive = Buffer.concat([file("long.txt", long), file("next.txt", "after"), end()]);
    expect(read(archive)).toEqual([
      { name: "long.txt", text: long },
      { name: "next.txt", text: "after" },
    ]);
  });

  it("handles a file that is exactly one block, and an empty file", () => {
    const exact = "y".repeat(BLOCK);
    const archive = Buffer.concat([file("exact.bin", exact), file("empty.txt", ""), file("last.txt", "z"), end()]);
    expect(read(archive)).toEqual([
      { name: "exact.bin", text: exact },
      { name: "empty.txt", text: "" },
      { name: "last.txt", text: "z" },
    ]);
  });

  it("keeps binary data byte for byte", () => {
    const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 128]);
    const archive = Buffer.concat([entry({ name: "blob.bin", size: 0, type: "0" }, bytes), end()]);
    const [only] = [...readTar(archive)];
    expect(only.name).toBe("blob.bin");
    expect(Buffer.compare(only.data, bytes)).toBe(0);
  });

  it("treats a NUL type byte (old tar) and type 7 (contiguous file) as regular files", () => {
    const archive = Buffer.concat([
      entry({ name: "old.txt", size: 0 }, Buffer.from("old")),
      entry({ name: "contig.txt", size: 0, type: "7" }, Buffer.from("contig")),
      end(),
    ]);
    expect(read(archive)).toEqual([
      { name: "old.txt", text: "old" },
      { name: "contig.txt", text: "contig" },
    ]);
  });

  it("skips directories, symlinks and other non-file entries but still reads the data after them", () => {
    const archive = Buffer.concat([
      entry({ name: "dir/", size: 0, type: "5" }),
      entry({ name: "link", size: 0, type: "2" }),
      file("dir/real.txt", "real"),
      end(),
    ]);
    expect(read(archive)).toEqual([{ name: "dir/real.txt", text: "real" }]);
  });

  it("skips a pax global header", () => {
    const global = Buffer.from(paxRecord("comment", "made by a test"));
    const archive = Buffer.concat([entry({ name: "pax_global_header", size: 0, type: "g" }, global), file("a.txt", "a"), end()]);
    expect(read(archive)).toEqual([{ name: "a.txt", text: "a" }]);
  });

  describe("long names", () => {
    const longPath = `${"deep/".repeat(30)}model.onnx`;

    it("uses a GNU long name (type L) for the entry that follows", () => {
      const archive = Buffer.concat([
        entry({ name: "././@LongLink", size: 0, type: "L" }, Buffer.from(`${longPath}\0`)),
        file("truncated-name", "data"),
        end(),
      ]);
      expect(read(archive)).toEqual([{ name: longPath, text: "data" }]);
    });

    it("uses a pax path record (type x) for the entry that follows", () => {
      const pax = Buffer.from(paxRecord("path", longPath));
      const archive = Buffer.concat([entry({ name: "PaxHeader/x", size: 0, type: "x" }, pax), file("short", "data"), end()]);
      expect(read(archive)).toEqual([{ name: longPath, text: "data" }]);
    });

    it("applies a long name to one entry only, not the ones after it", () => {
      const archive = Buffer.concat([
        entry({ name: "././@LongLink", size: 0, type: "L" }, Buffer.from(`${longPath}\0`)),
        file("first", "1"),
        file("second", "2"),
        end(),
      ]);
      expect(read(archive).map((e) => e.name)).toEqual([longPath, "second"]);
    });

    it("keeps the header name when a pax record has no path", () => {
      const pax = Buffer.from(paxRecord("mtime", "1700000000"));
      const archive = Buffer.concat([entry({ name: "PaxHeader/x", size: 0, type: "x" }, pax), file("plain.txt", "p"), end()]);
      expect(read(archive)).toEqual([{ name: "plain.txt", text: "p" }]);
    });

    it("still strips a leading ./ from a long name", () => {
      const archive = Buffer.concat([
        entry({ name: "././@LongLink", size: 0, type: "L" }, Buffer.from(`./${longPath}\0`)),
        file("x", "d"),
        end(),
      ]);
      expect(read(archive).map((e) => e.name)).toEqual([longPath]);
    });
  });

  it("stops at the end marker and ignores anything after it", () => {
    const archive = Buffer.concat([file("a.txt", "a"), end(), file("ghost.txt", "boo")]);
    expect(read(archive).map((e) => e.name)).toEqual(["a.txt"]);
  });

  it("returns the entries it has read when the archive has no end marker", () => {
    const archive = Buffer.concat([file("a.txt", "a"), file("b.txt", "b")]);
    expect(read(archive).map((e) => e.name)).toEqual(["a.txt", "b.txt"]);
  });

  it("is lazy: a caller can stop after the first entry", () => {
    const archive = Buffer.concat([file("a.txt", "a"), file("b.txt", "b"), end()]);
    const it = readTar(archive);
    expect(it.next().value).toMatchObject({ name: "a.txt" });
    expect(it.return(undefined).done).toBe(true);
  });
});
