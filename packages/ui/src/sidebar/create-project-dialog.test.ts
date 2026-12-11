import { expect, test } from "bun:test";
import { folderName } from "./CreateProjectDialog";

test("the suggested project name is the chosen folder's own name on either platform", () => {
  expect(folderName("/Users/me/boards/amp-v2")).toBe("amp-v2");
  expect(folderName("/Users/me/boards/amp-v2/")).toBe("amp-v2");
  expect(folderName("C:\\boards\\amp v2\\")).toBe("amp v2");
  expect(folderName("")).toBe("");
});
