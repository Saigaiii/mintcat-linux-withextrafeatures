/**
 * Files dropped on the main window. The main window leaves drag-and-drop to the webview (so the
 * mod list can be reordered by dragging), which means a dropped file used to replace the whole
 * app with the file's contents. Now:
 *  - a .json file opens "Import profile" when it is a profile exported from MINTCAT, else
 *    "Import from mint" (mint's mod_data.json) with it,
 *  - .pak/.zip files open Add Mod → Local with them,
 *  - dropped web links (e.g. a mod.io page dragged from the browser) open Add Mod → Online,
 *  - anything else is ignored with a short hint.
 * Drags that don't carry files or links (the mod list's own reordering) are left alone. The
 * listeners run in the capture phase because the mod list's tree stops drop events on its rows.
 */
import React from "react";
import {t} from "i18next";
import {message} from "antd";
import {readTextFile} from "@tauri-apps/plugin-fs";
import {openMintImport} from "@/dialogs/MintImportDialog";
import {openProfileImport} from "@/dialogs/ProfileImportDialog";
import {looksLikePortableProfile, PROFILE_FILE_SUFFIX} from "@/services/ProfileTransfer";
import {openWindow} from "@/dialogs/AddModDialog/open.ts";
import {AddModType} from "@/dialogs/AddModDialog/index.tsx";

function isExternalDrag(e: DragEvent): boolean {
    const types = Array.from(e.dataTransfer?.types ?? []);
    return types.includes("Files") || types.includes("text/uri-list");
}

function readType(dt: DataTransfer, type: string): string {
    try {
        return dt.getData(type) || "";
    } catch {
        return "";
    }
}

/**
 * The dropped files' file:// URIs and web links. WebKitGTK gives web content no File objects for a
 * file manager's drop and blanks file URLs in text/uri-list, but keeps them in the text/html it
 * builds for the drop (<a>file:///…</a>), so that is read too.
 */
function droppedUris(dt: DataTransfer): string[] {
    const candidates: string[] = [...readType(dt, "text/uri-list").split(/\r?\n/)];
    const html = readType(dt, "text/html");
    if (html) {
        const doc = new DOMParser().parseFromString(html, "text/html");
        doc.querySelectorAll("a").forEach(a => {
            candidates.push(a.getAttribute("href") ?? "");
            candidates.push(...(a.textContent ?? "").split(/\s*\n\s*/));
        });
    }
    candidates.push(...readType(dt, "text/plain").split(/\r?\n/));
    const seen = new Set<string>();
    return candidates
        .map(line => line.trim())
        .filter(line => /^(file|https?):\/\//i.test(line))
        .filter(line => !seen.has(line) && !!seen.add(line));
}

/** Paths of the dropped files. */
function droppedPaths(uris: string[]): string[] {
    return uris
        .filter(line => line.toLowerCase().startsWith("file://"))
        .map(uri => {
            try {
                return decodeURIComponent(new URL(uri).pathname);
            } catch {
                return "";
            }
        })
        .filter(Boolean);
}

/** A dropped .json: an exported MINTCAT profile, or mint's mod list */
async function openJson(path: string, text?: string) {
    if (text == null && path.toLowerCase().endsWith(PROFILE_FILE_SUFFIX)) {
        await openProfileImport({path});
        return;
    }
    let content = text;
    if (content == null) {
        try {
            content = await readTextFile(path);
        } catch {
            content = undefined;
        }
    }
    if (content != null && looksLikePortableProfile(content)) await openProfileImport({path, text: content});
    else await openMintImport(content != null ? {path, text: content} : {path});
}

export function useFileDrop() {
    React.useEffect(() => {
        const allow = (e: DragEvent) => {
            if (!isExternalDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        };

        const onDrop = (e: DragEvent) => {
            if (!isExternalDrag(e) || !e.dataTransfer) return;
            e.preventDefault();
            e.stopPropagation();
            const files = Array.from(e.dataTransfer.files);
            const uris = droppedUris(e.dataTransfer);
            const paths = droppedPaths(uris);

            const json = files.find(f => /\.json$/i.test(f.name));
            if (json) {
                const path = paths.find(p => p.endsWith("/" + json.name)) ?? json.name;
                json.text()
                    .then(text => openJson(path, text))
                    .catch(err => message.error(t("mintImport.readFailed", {reason: String(err)})));
                return;
            }
            const jsonPath = paths.find(p => /\.json$/i.test(p));
            if (jsonPath) {
                openJson(jsonPath).catch(console.error);
                return;
            }

            const archives = paths.filter(p => /\.(pak|zip)$/i.test(p));
            if (archives.length > 0) {
                openWindow(AddModType.LOCAL, 0, "", undefined, archives).catch(console.error);
                return;
            }
            const links = uris.filter(u => /^https?:\/\//i.test(u));
            if (links.length > 0) {
                openWindow(AddModType.ONLINE, 0, links.join("\n")).catch(console.error);
                return;
            }
            const hasArchive = files.some(f => /\.(pak|zip)$/i.test(f.name));
            message.info(t(hasArchive ? "mintImport.dropLocal" : "mintImport.dropNotJson"));
        };

        window.addEventListener("dragenter", allow, true);
        window.addEventListener("dragover", allow, true);
        window.addEventListener("drop", onDrop, true);
        return () => {
            window.removeEventListener("dragenter", allow, true);
            window.removeEventListener("dragover", allow, true);
            window.removeEventListener("drop", onDrop, true);
        };
    }, []);
}
