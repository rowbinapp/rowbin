import { expect, test } from "bun:test";
import { fileName, parentFolder, pathInside } from "../src/platform";

test("native parent navigation preserves drive roots, network shares and Unix filenames", () => {
  for (const root of ["C:\\", "\\\\?\\D:\\", "\\\\host\\share\\", "\\\\?\\UNC\\host\\share\\"]) {
    expect(parentFolder(root)).toBe(root);
    expect(parentFolder(`${root}Reports`)).toBe(root);
    expect(parentFolder(`${root}Reports\\Q1.csv`)).toBe(`${root}Reports`);
    expect(fileName(`${root}Reports\\Q1.csv`)).toBe("Q1.csv");
  }
  expect(parentFolder("/Reports")).toBe("/");
  expect(fileName("/Reports/a\\b.txt")).toBe("a\\b.txt");
});

test("agent handoff matches the selected folder across native path spellings", () => {
  expect(pathInside("/Reports/a\\b.txt", "/Reports/")).toBe(true);
  expect(pathInside("/Reports/a.txt", "/reports")).toBe(false);
  expect(pathInside("/Reports-2026/a.txt", "/Reports")).toBe(false);
  expect(pathInside("/Reports/a.txt", "")).toBe(false);
  expect(pathInside("C:\\Reports\\Q1.csv", "c:\\reports\\")).toBe(true);
  expect(pathInside("C:/Reports/Q1.csv", "c:/reports")).toBe(true);
  expect(pathInside("\\\\?\\D:\\Reports\\Q1.csv", "D:\\Reports")).toBe(true);
  expect(pathInside("\\\\host\\share\\file.txt", "\\\\?\\UNC\\HOST\\share\\")).toBe(true);
  expect(pathInside("\\\\host\\shared\\file.txt", "\\\\host\\share")).toBe(false);
  expect(pathInside("D:\\Reports\\Q1.csv", "C:\\Reports")).toBe(false);
});
