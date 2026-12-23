import { describe, expect, test } from "bun:test";
import { basename, isWindowsDrivePath, localFilePath, projectRelativePath } from "./util";

describe("#187: Windows path normalization and project containment", () => {
  const winRoot = "C:\\Fabdesk Projects\\Example";

  test("recognizes Windows drive paths with forward or back slashes", () => {
    expect(isWindowsDrivePath("C:/Fabdesk Projects/Example/renders/board.png")).toBe(true);
    expect(isWindowsDrivePath("c:\\Fabdesk Projects\\Example\\exports\\board.zip")).toBe(true);
    expect(isWindowsDrivePath("https://example.com/a.png")).toBe(false);
    expect(isWindowsDrivePath("javascript:alert(1)")).toBe(false);
  });

  test("resolves in-project C:/, backslashes, drive-case, file:///, encoded spaces, and non-ASCII", () => {
    expect(projectRelativePath("C:/Fabdesk Projects/Example/renders/usb-c-led.png", winRoot)).toBe(
      "renders/usb-c-led.png",
    );
    expect(projectRelativePath("c:\\Fabdesk Projects\\Example\\exports\\board.zip", winRoot)).toBe(
      "exports/board.zip",
    );
    expect(projectRelativePath("C:/Fabdesk%20Projects/Example/board.kicad_pro", winRoot)).toBe(
      "board.kicad_pro",
    );
    expect(projectRelativePath("file:///C:/Fabdesk%20Projects/Example/FABRICATION.md", winRoot)).toBe(
      "FABRICATION.md",
    );
    expect(projectRelativePath("C:/Fabdesk Projects/Example/renders/板子-v1.png", winRoot)).toBe(
      "renders/板子-v1.png",
    );
    expect(projectRelativePath("./renders/usb-c-led.png", winRoot)).toBe("renders/usb-c-led.png");
  });

  test("rejects traversal and out-of-project Windows paths", () => {
    expect(projectRelativePath("C:/Fabdesk Projects/Other/secret.zip", winRoot)).toBeNull();
    expect(projectRelativePath("C:/Fabdesk Projects/Example/../Other/secret.zip", winRoot)).toBeNull();
    expect(projectRelativePath("../secret.zip", winRoot)).toBeNull();
    expect(localFilePath("C:/Windows/System32/cmd.exe")).toBe("C:/Windows/System32/cmd.exe");
  });

  test("basename handles both POSIX and Windows separators", () => {
    expect(basename("C:\\Fabdesk Projects\\Example\\board.zip")).toBe("board.zip");
    expect(basename("renders/usb-c-led.png")).toBe("usb-c-led.png");
  });
});
