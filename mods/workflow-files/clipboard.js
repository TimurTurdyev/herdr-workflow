// From Herdr Power Tools 2905dda, file-explorer/ops.js: its CLIP as it is, called only to write, on macOS only.
import { exec } from "herdr";

// Files on the clipboard, as Finder puts them there and takes them: `write <path>...` replaces
// what it holds, anything else prints the paths it holds as JSON. Text is not enough for this,
// and AppKit is reached through `osascript`, which asks no other app for anything.
const CLIP = 'ObjC.import("AppKit"); function run(argv) { const pb = $.NSPasteboard.generalPasteboard; '
  + 'if (argv[0] === "write") { pb.clearContents; const urls = $.NSMutableArray.alloc.init; '
  + 'for (const p of argv.slice(1)) urls.addObject($.NSURL.fileURLWithPath(p)); return String(pb.writeObjects(urls)); } '
  + 'const urls = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $()), out = []; '
  + 'for (let i = 0; i < (urls.isNil() ? 0 : urls.count); i++) { const u = urls.objectAtIndex(i); if (u.isFileURL) out.push(ObjC.unwrap(u.path)); } '
  + 'return JSON.stringify(out); }';

// paths: absolute, of this computer. {} once the clipboard holds them, or {error}.
export async function copyFiles(paths) {
  const r = await exec("osascript", ["-l", "JavaScript", "-e", CLIP, "write", ...paths]).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  return r.code === 0 && r.stdout.trim() === "true" ? {} : { error: r.stderr.trim() || "The clipboard didn't take it" };
}
