import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  paginateItems,
} from "../src/pagination.js";

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function rawCursor(payload: string): string {
  return btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function range(length: number): number[] {
  return Array.from({ length }, (_, i) => i);
}

describe("encodeCursor / decodeCursor", () => {
  it.each([0, 1, 49, 50, 200, 123_456, Number.MAX_SAFE_INTEGER])(
    "round-trips offset %s",
    (offset) => {
      expect(decodeCursor(encodeCursor(offset))).toBe(offset);
    },
  );

  it("is deterministic and URL-safe", () => {
    const cursor = encodeCursor(1_000);

    expect(encodeCursor(1_000)).toBe(cursor);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("produces distinct cursors for distinct offsets", () => {
    const cursors = new Set(range(500).map(encodeCursor));

    expect(cursors.size).toBe(500);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects encoding invalid offset %s",
    (offset) => {
      expect(() => encodeCursor(offset)).toThrow(RangeError);
    },
  );

  it.each([
    ["empty string", ""],
    ["plain number", "10"],
    ["garbage", "not a cursor!"],
    ["whitespace-padded", ` ${encodeCursor(10)} `],
    ["base64 padding", `${encodeCursor(10)}==`],
    ["wrong version", rawCursor("v2.10.00000000")],
    ["negative offset", rawCursor("v1.-10.00000000")],
    ["fractional offset", rawCursor("v1.1.5.00000000")],
    ["leading zeros", rawCursor("v1.010.00000000")],
    ["missing checksum", rawCursor("v1.10")],
    ["bad checksum", rawCursor("v1.10.00000000")],
    ["unsafe offset", rawCursor("v1.9007199254740993.00000000")],
  ])("rejects %s", (_label, cursor) => {
    expect(() => decodeCursor(cursor)).toThrow(InvalidCursorError);
  });

  it("rejects non-string cursors", () => {
    expect(() => decodeCursor(42 as unknown as string)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(undefined as unknown as string)).toThrow(
      InvalidCursorError,
    );
  });

  it("rejects a cursor whose offset was edited without the checksum", () => {
    const original = atob(encodeCursor(50));
    const edited = original.replace("v1.50.", "v1.51.");

    expect(() => decodeCursor(rawCursor(edited))).toThrow(/checksum/);
  });

  it("rejects every single-character substitution of a valid cursor", () => {
    const cursor = encodeCursor(150);
    for (let i = 0; i < cursor.length; i += 1) {
      for (const replacement of BASE64URL_ALPHABET) {
        if (replacement === cursor[i]) continue;
        const tampered = cursor.slice(0, i) + replacement + cursor.slice(i + 1);
        expect(() => decodeCursor(tampered), tampered).toThrow(InvalidCursorError);
      }
    }
  });

  it("rejects truncated cursors", () => {
    const cursor = encodeCursor(75);
    for (let length = 0; length < cursor.length; length += 1) {
      expect(() => decodeCursor(cursor.slice(0, length))).toThrow(InvalidCursorError);
    }
  });
});

describe("paginateItems", () => {
  it("returns the first page with defaults", () => {
    const page = paginateItems(range(120));

    expect(page.items).toEqual(range(50));
    expect(page.total).toBe(120);
    expect(page.nextCursor).toBe(encodeCursor(50));
  });

  it("walks every page in order until nextCursor is absent", () => {
    const items = range(23);
    const seen: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = paginateItems(items, { cursor, pageSize: 5 });
      expect(page.total).toBe(23);
      seen.push(...page.items);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== undefined);

    expect(pages).toBe(5);
    expect(seen).toEqual(items);
  });

  it("omits nextCursor when the last page is exactly full", () => {
    const page = paginateItems(range(10), { cursor: encodeCursor(5), pageSize: 5 });

    expect(page).toEqual({ items: [5, 6, 7, 8, 9], total: 10 });
    expect("nextCursor" in page).toBe(false);
  });

  it("returns a single page when items fit", () => {
    expect(paginateItems(["a", "b"], { pageSize: 5 })).toEqual({
      items: ["a", "b"],
      total: 2,
    });
  });

  it("handles an empty collection", () => {
    expect(paginateItems([])).toEqual({ items: [], total: 0 });
  });

  it("returns an empty last page for a cursor past the end", () => {
    expect(paginateItems(range(3), { cursor: encodeCursor(10) })).toEqual({
      items: [],
      total: 3,
    });
  });

  it("accepts pageSize equal to maxPageSize", () => {
    const page = paginateItems(range(300), { pageSize: 200 });

    expect(page.items).toHaveLength(200);
    expect(page.nextCursor).toBe(encodeCursor(200));
  });

  it("honours a custom maxPageSize", () => {
    expect(paginateItems(range(5), { pageSize: 3, maxPageSize: 3 }).items).toEqual([
      0, 1, 2,
    ]);
    expect(() => paginateItems(range(5), { maxPageSize: 10 })).toThrow(/exceeds/);
  });

  it("does not mutate the source array", () => {
    const items = range(10);
    const page = paginateItems(items, { pageSize: 3 });
    page.items.push(99);

    expect(items).toEqual(range(10));
  });

  it("is deterministic for identical inputs", () => {
    const items = range(42);
    const options = { cursor: encodeCursor(7), pageSize: 9 };

    expect(paginateItems(items, options)).toEqual(paginateItems(items, options));
  });

  it("rejects pageSize larger than maxPageSize", () => {
    expect(() => paginateItems(range(5), { pageSize: 201 })).toThrow(RangeError);
  });

  it.each([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid pageSize %s",
    (pageSize) => {
      expect(() => paginateItems(range(5), { pageSize })).toThrow(/pageSize/);
    },
  );

  it.each([0, -1, 2.5, Number.NaN])("rejects invalid maxPageSize %s", (maxPageSize) => {
    expect(() => paginateItems(range(5), { pageSize: 1, maxPageSize })).toThrow(
      /maxPageSize/,
    );
  });

  it("rejects tampered and negative cursors", () => {
    expect(() =>
      paginateItems(range(5), { cursor: rawCursor("v1.-1.00000000") }),
    ).toThrow(InvalidCursorError);
    expect(() => paginateItems(range(5), { cursor: "bogus" })).toThrow(
      InvalidCursorError,
    );
    expect(() => paginateItems(range(5), { cursor: "" })).toThrow(InvalidCursorError);
  });

  it("rejects non-array items", () => {
    expect(() => paginateItems("abc" as unknown as string[])).toThrow(TypeError);
  });
});
