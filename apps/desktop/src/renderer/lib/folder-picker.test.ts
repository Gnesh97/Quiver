import { describe, expect, it, vi } from "vitest";
import {
  joinFolderPath,
  LAST_SELECTED_FOLDER_KEY,
  parentDir,
  pickFolder,
} from "./folder-picker";

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { data.set(key, value); }),
    data,
  };
}

describe("parentDir", () => {
  it("handles Windows drive paths", () => {
    expect(parentDir("C:\\Users\\Gnesh\\Desktop\\Projects\\app")).toBe("C:\\Users\\Gnesh\\Desktop\\Projects");
    expect(parentDir("C:\\Users\\Gnesh\\app\\")).toBe("C:\\Users\\Gnesh");
    expect(parentDir("C:\\Users")).toBe("C:\\");
    expect(parentDir("C:\\")).toBe("C:\\");
    expect(parentDir("C:/Users/app")).toBe("C:/Users");
    expect(parentDir("C:/Users")).toBe("C:/");
  });

  it("handles UNC paths", () => {
    expect(parentDir("\\\\server\\share\\dir\\sub")).toBe("\\\\server\\share\\dir");
    expect(parentDir("\\\\server\\share\\dir\\")).toBe("\\\\server\\share");
    expect(parentDir("\\\\server\\share")).toBe("\\\\server\\share");
    expect(parentDir("//server/share/dir/sub")).toBe("//server/share/dir");
    expect(parentDir("//server/share")).toBe("//server/share");
  });

  it("handles POSIX paths", () => {
    expect(parentDir("/Users/me/app")).toBe("/Users/me");
    expect(parentDir("/Users/me/app/")).toBe("/Users/me");
    expect(parentDir("/home/ava/Notes\\Archive/Projects")).toBe("/home/ava/Notes\\Archive");
    expect(parentDir("/Users")).toBe("/");
    expect(parentDir("/")).toBe("/");
  });

  it("returns undefined for empty, whitespace, or relative single segments", () => {
    expect(parentDir("")).toBeUndefined();
    expect(parentDir("   ")).toBeUndefined();
    expect(parentDir("relative")).toBeUndefined();
  });
});

describe("joinFolderPath", () => {
  it("joins Windows base paths using backslashes", () => {
    expect(joinFolderPath("C:\\Vault", "🏰 300-Projects/app")).toBe("C:\\Vault\\🏰 300-Projects\\app");
    expect(joinFolderPath("C:\\Vault\\", "/sub/dir")).toBe("C:\\Vault\\sub\\dir");
  });

  it("joins POSIX base paths using forward slashes and preserves literal backslashes", () => {
    expect(joinFolderPath("/Users/me/Vault", "Projects/app")).toBe("/Users/me/Vault/Projects/app");
    expect(joinFolderPath("/Users/me/Vault/", "/Projects/app/")).toBe("/Users/me/Vault/Projects/app");
    expect(joinFolderPath("/home/ava/Notes\\Archive", "Projects/App")).toBe("/home/ava/Notes\\Archive/Projects/App");
    expect(joinFolderPath("/home/ava/Notes\\", "Projects/App")).toBe("/home/ava/Notes\\/Projects/App");
  });
});

describe("pickFolder", () => {
  it("passes preferredPath and remembered fallback to selectFolder and saves the chosen folder", async () => {
    const storage = makeMemoryStorage({ [LAST_SELECTED_FOLDER_KEY]: "C:\\Old" });
    const selectFolder = vi.fn(async () => "C:\\Vault\\Projects");

    const chosen = await pickFolder("C:\\Vault", { selectFolder, storage });

    expect(selectFolder).toHaveBeenCalledWith("C:\\Vault", "C:\\Old");
    expect(chosen).toBe("C:\\Vault\\Projects");
    expect(storage.setItem).toHaveBeenCalledWith(LAST_SELECTED_FOLDER_KEY, "C:\\Vault\\Projects");
  });

  it("reads the remembered folder from localStorage when preferredPath is omitted or empty", async () => {
    const storage = makeMemoryStorage({ [LAST_SELECTED_FOLDER_KEY]: "C:\\Remembered" });
    const selectFolder = vi.fn(async () => "C:\\Picked");

    await pickFolder(undefined, { selectFolder, storage });
    expect(selectFolder).toHaveBeenLastCalledWith("C:\\Remembered");

    await pickFolder("   ", { selectFolder, storage });
    expect(selectFolder).toHaveBeenLastCalledWith("C:\\Picked");
  });

  it("passes undefined when preferredPath is omitted and storage is empty", async () => {
    const storage = makeMemoryStorage();
    const selectFolder = vi.fn(async () => null);

    const chosen = await pickFolder(undefined, { selectFolder, storage });

    expect(selectFolder).toHaveBeenCalledWith(undefined);
    expect(chosen).toBeNull();
  });

  it("preserves existing stored folder when user cancels", async () => {
    const storage = makeMemoryStorage({ [LAST_SELECTED_FOLDER_KEY]: "C:\\KeepMe" });
    const selectFolder = vi.fn(async () => null);

    const chosen = await pickFolder("C:\\Start", { selectFolder, storage });

    expect(chosen).toBeNull();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.data.get(LAST_SELECTED_FOLDER_KEY)).toBe("C:\\KeepMe");
  });

  it("does not throw when localStorage throws", async () => {
    const storage = {
      getItem: vi.fn(() => { throw new Error("blocked"); }),
      setItem: vi.fn(() => { throw new Error("quota"); }),
    };
    const selectFolder = vi.fn(async () => "C:\\Picked");

    await expect(pickFolder(undefined, { selectFolder, storage })).resolves.toBe("C:\\Picked");
    expect(selectFolder).toHaveBeenCalledWith(undefined);
  });
});
