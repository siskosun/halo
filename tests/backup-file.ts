import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveChunked } from "../ops/backup-file.ts";

for (const key of ["records", "deltas"]) {
  const header = {
    format: 10,
    tenant: "a",
    [key === "records" ? "seq" : "high"]: 1,
  };
  const rows = [{ text: "快照🌏" }, { text: "变更" }];
  const expected = JSON.stringify({ ...header, [key]: rows });

  test(key + " failure and retry", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "halo-backup-"));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const path = join(dir, "output.json");
    const save = (items: unknown[] = rows) =>
      saveChunked(path, header, key, items);
    assert.throws(() => save([rows[0], 1n]), TypeError);
    assert.deepEqual(fs.readdirSync(dir), []);
    const stalled = t.mock.method(fs, "writeSync", () => 0);
    assert.throws(() => save(), /写入/);
    stalled.mock.restore();
    assert.deepEqual(fs.readdirSync(dir), []);

    const short = t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer) =>
      writeSync(fd, bytes.subarray(0, 2)),
    );
    const digest = save();
    short.mock.restore();
    const content = fs.readFileSync(path);
    assert.equal(content.toString(), expected);
    assert.deepEqual(JSON.parse(content.toString()), {
      ...header,
      [key]: rows,
    });
    assert.equal(digest, createHash("sha256").update(content).digest("hex"));
    assert.throws(() => save([]), { code: "EEXIST" });
    assert.equal(fs.readFileSync(path, "utf8"), expected);
    assert.deepEqual(fs.readdirSync(dir), ["output.json"]);
  });

  test(key + " another writer wins during serialization", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "halo-race-"));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const path = join(dir, "output.json");
    const competitor = {
      toJSON() {
        saveChunked(path, header, key, rows);
        return "loser";
      },
    };
    assert.throws(() => saveChunked(path, header, key, [competitor]), {
      code: "EEXIST",
    });
    assert.equal(fs.readFileSync(path, "utf8"), expected);
    assert.deepEqual(fs.readdirSync(dir), ["output.json"]);
  });
}

test("publication failure and cleanup warning", (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "halo-publish-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const path = join(dir, "output.json");
  const save = () => saveChunked(path, { format: 10 }, "records", []);
  const unsupported = t.mock.method(fs, "linkSync", () => {
    throw Error("unsupported");
  });
  assert.throws(save, /unsupported/);
  unsupported.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), []);

  const warn = t.mock.method(console, "warn", () => {});
  const cleanup = t.mock.method(fs, "unlinkSync", () => {
    throw Error("locked");
  });
  const digest = save();
  cleanup.mock.restore();
  assert.equal(warn.mock.calls[0].arguments[0], "备份已发布");
  const content = fs.readFileSync(path);
  assert.deepEqual(JSON.parse(content.toString()), { format: 10, records: [] });
  assert.equal(digest, createHash("sha256").update(content).digest("hex"));
});
