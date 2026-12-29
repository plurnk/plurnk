// Shared external editor ($VISUAL / $EDITOR) handoff helper without shell argument splitting or DEP0190
// ({§cli-term-mode}, {§cli-inline-review}).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ExternalEditorOptions {
    readonly prefix?: string;
    readonly filename?: string;
    readonly fallbackEditor?: string;
}

export const resolveExternalEditorCommand = (
    env: Readonly<Record<string, string | undefined>>,
    fallbackEditor = "vi",
): string => {
    const visual = env.VISUAL?.trim();
    if (visual && visual.length > 0) return visual;
    const editor = env.EDITOR?.trim();
    if (editor && editor.length > 0) return editor;
    return fallbackEditor;
};

export const editInExternalEditor = (
    initialText: string,
    env: Readonly<Record<string, string | undefined>>,
    options?: ExternalEditorOptions,
): string | null => {
    const editorCmd = resolveExternalEditorCommand(env, options?.fallbackEditor ?? "vi");
    if (editorCmd.length === 0) {
        return null;
    }
    const baseTmp = env.TMPDIR && env.TMPDIR.trim().length > 0 ? env.TMPDIR : tmpdir();
    const tmpDir = mkdtempSync(join(baseTmp, options?.prefix ?? "plurnk-editor-"));
    const tmpFile = join(tmpDir, options?.filename ?? "buffer.md");
    try {
        writeFileSync(tmpFile, initialText, "utf8");
        const res = spawnSync("sh", ["-c", `${editorCmd} "$1"`, "sh", tmpFile], {
            stdio: "inherit",
            env: env as NodeJS.ProcessEnv,
        });
        if (res.status === 0) {
            return readFileSync(tmpFile, "utf8");
        }
        return null;
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
};
