import { expect, test } from "bun:test";
import { fileName, parentFolder } from "../src/platform";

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
