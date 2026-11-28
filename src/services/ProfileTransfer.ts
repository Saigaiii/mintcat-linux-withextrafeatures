/**
 * Moving a profile to another computer. Export writes a profile's list to a file: its folders, the
 * order, which mods are on, where each mod comes from (its mod.io / Nexus / ModCat link and picked
 * Nexus file) and, for local mods, the file's name, size and place. Import reads such a file into
 * a new profile. Online mods are added from their links (downloaded at the next install, like any
 * added mod); local mods need their file on this computer, so the import first shows which files
 * it found and which ones still have to be copied over.
 *
 * Nothing is removed or replaced: the import makes a new profile, and mods this computer already
 * has are only put into it.
 */
import {exists, stat} from "@tauri-apps/plugin-fs";
import {t} from "i18next";
import {StorageAPI} from "@/storage";
import {HomeService} from "@/services/HomeService";
import {ModService} from "@/services/ModService";
import {ModioApi} from "@/apis/modio";
import {NexusModsApi} from "@/apis/nexusmods";
import {NexusFileChoice} from "@/services/NexusFileChoice";
import type {NexusFileChoiceRecord} from "@/apis/nexusmods/files";
import {logActivity} from "@/services/ActivityLog";
import {fileNameOf, localModPath, parentDir} from "@/services/LocalModRelocation";
import {FileFinder, isRateLimited, MAX_RETRIES, MAX_SAME_ERRORS, sleep, type ImportProgress} from "@/services/MintImport";
import {ModSourceType} from "@/models/mod/types";
import type {ProfileData, ProfileFolderData} from "@/storage/dao/ProfileDAO";
import type {CompleteModData} from "@/storage/dao/ModDAO";

export const PROFILE_FILE_FORMAT = "mintcat-profile";
export const PROFILE_FILE_VERSION = 1;
export const PROFILE_FILE_SUFFIX = ".mintcat-profile.json";
/** Profile names are kept this short elsewhere too */
export const PROFILE_NAME_MAX = 20;

export interface PortableFolder {
    /** Only used to link folders and mods within the file */
    id: number;
    parent: number | null;
    name: string;
    order: number;
    expanded: boolean;
}

export interface PortableFile {
    name: string;
    /** Bytes (0: not known) */
    size: number;
    /** Where it was on the computer it was exported from */
    path: string;
}

export interface PortableMod {
    folder: number | null;
    order: number;
    enabled: boolean;
    /** "Modio", "nexusmods", "Local", … */
    source: string;
    /** The mod's link; for a local mod, its file's path on the computer it was exported from */
    url: string;
    /** As shown in the list */
    name: string;
    /** The name it came with (a different `name` was given in MINTCAT) */
    originalName: string;
    /** The Nexus file picked when the mod has several */
    nexusFile?: NexusFileChoiceRecord;
    /** Local mods */
    file?: PortableFile;
}

export interface PortableProfile {
    format: typeof PROFILE_FILE_FORMAT;
    version: number;
    exportedAt: string;
    /** What made it, e.g. "MINTCAT Linux+ v0.6.0 · build 37" */
    app: string;
    game: { name: string; displayName: string };
    profile: { name: string; description: string };
    folders: PortableFolder[];
    mods: PortableMod[];
}

// ---------------------------------------------------------------------------------------------
// Export

export function isLocalSource(source: string): boolean {
    return source === ModSourceType.Local;
}

/** Folders parents first, each level in list order */
export function foldersInTreeOrder<F extends { id: number; parent: number | null; order: number }>(folders: F[]): F[] {
    const ids = new Set(folders.map(f => f.id));
    const children = new Map<number | null, F[]>();
    for (const f of folders) {
        const parent = f.parent != null && ids.has(f.parent) && f.parent !== f.id ? f.parent : null;
        children.set(parent, [...(children.get(parent) ?? []), parent === f.parent ? f : {...f, parent: null}]);
    }
    const out: F[] = [];
    const seen = new Set<number>();
    const walk = (parent: number | null) => {
        for (const f of (children.get(parent) ?? []).sort((a, b) => a.order - b.order)) {
            if (seen.has(f.id)) continue;
            seen.add(f.id);
            out.push(f);
            walk(f.id);
        }
    };
    walk(null);
    // folders in a loop of parents (broken data): at the top level
    for (const f of folders) if (!seen.has(f.id)) out.push({...f, parent: null});
    return out;
}

/** "Parent / Child" names of the file's folders */
export function folderPaths(folders: PortableFolder[]): Map<number, string> {
    const byId = new Map(folders.map(f => [f.id, f]));
    const paths = new Map<number, string>();
    for (const f of folders) {
        const parts = [f.name];
        let parent = f.parent != null ? byId.get(f.parent) : undefined;
        for (let guard = 0; parent && guard < 20; guard++) {
            parts.unshift(parent.name);
            parent = parent.parent != null ? byId.get(parent.parent) : undefined;
        }
        paths.set(f.id, parts.join(" / "));
    }
    return paths;
}

/** Mods in list order: by folder (tree order), then their place in it */
export function modsInListOrder<M extends { folder: number | null; order: number }>(mods: M[], folders: PortableFolder[]): M[] {
    const rank = new Map(foldersInTreeOrder(folders).map((f, i) => [f.id, i]));
    return [...mods].sort((a, b) =>
        (a.folder != null ? rank.get(a.folder) ?? 1e9 : -1) - (b.folder != null ? rank.get(b.folder) ?? 1e9 : -1)
        || a.order - b.order);
}

async function fileSize(path: string, known: number): Promise<number> {
    try {
        if (path && await exists(path)) return (await stat(path)).size;
    } catch {
        // keep what the database says
    }
    return known || 0;
}

/** The profile's list as a portable file */
export async function buildPortableProfile(profileId: number, app: string): Promise<PortableProfile> {
    const profiles = await StorageAPI.getProfiles();
    const modsApi = await StorageAPI.getMods();
    const profile = await profiles.getProfileById(profileId);
    if (!profile?.id) throw new Error("profile not found");
    const game = await (await StorageAPI.getGames()).getGameById(profile.gameId);

    const folders: PortableFolder[] = (await profiles.getProfileFolders(profile.id))
        .filter((f: ProfileFolderData) => f.id != null)
        .map((f: ProfileFolderData) => ({
            id: f.id!,
            parent: f.parentFolderId ?? null,
            name: f.name,
            order: f.sortOrder ?? 0,
            expanded: f.isExpanded ?? true,
        }));
    const entries = await profiles.getProfileMods(profile.id);
    const data = new Map<number, CompleteModData>(
        (await modsApi.getBatchCompleteModDataOptimized(entries.map(e => e.modId!)))
            .filter((m: CompleteModData) => m.modId != null)
            .map((m: CompleteModData) => [m.modId!, m]));

    const folderIds = new Set(folders.map(f => f.id));
    const mods: PortableMod[] = [];
    for (const entry of entries) {
        const mod = data.get(entry.modId!);
        if (!mod) continue;
        const item: PortableMod = {
            folder: entry.parentFolderId != null && folderIds.has(entry.parentFolderId) ? entry.parentFolderId : null,
            order: entry.sortOrder ?? 0,
            enabled: entry.isEnabled ?? true,
            source: mod.sourceType || ModSourceType.Unknown,
            url: mod.url || "",
            name: mod.displayName || mod.originalName || "",
            originalName: mod.originalName || "",
        };
        if (isLocalSource(item.source)) {
            const path = localModPath(mod);
            item.url = path;
            item.file = {name: fileNameOf(path), size: await fileSize(path, mod.download?.fileSize ?? 0), path};
        } else if (mod.sourceType === ModSourceType.Nexusmods) {
            const parsed = NexusModsApi.parseModLinks(mod.url || "");
            const choice = parsed ? await NexusFileChoice.get(parsed.domain, parsed.modId) : undefined;
            if (choice) item.nexusFile = {...choice};
        }
        mods.push(item);
    }

    return {
        format: PROFILE_FILE_FORMAT,
        version: PROFILE_FILE_VERSION,
        exportedAt: new Date().toISOString(),
        app,
        game: {name: game?.name ?? "", displayName: game?.displayName ?? game?.name ?? ""},
        profile: {name: profile.displayName || profile.name, description: profile.description ?? ""},
        folders: foldersInTreeOrder(folders),
        mods: modsInListOrder(mods, folders),
    };
}

/** A file name for the export ("My mods.mintcat-profile.json") */
export function exportFileName(profileName: string): string {
    const safe = profileName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim() || "profile";
    return safe + PROFILE_FILE_SUFFIX;
}

// ---------------------------------------------------------------------------------------------
// Reading a file

/** Read an exported profile; throws Error("not-profile") for other files */
export function parsePortableProfile(text: string): PortableProfile {
    let raw: any;
    try {
        raw = JSON.parse(text.replace(/^﻿/, ""));
    } catch {
        throw new Error("not-profile");
    }
    if (!raw || raw.format !== PROFILE_FILE_FORMAT || !Array.isArray(raw.mods)) throw new Error("not-profile");
    if (Number(raw.version) > PROFILE_FILE_VERSION) throw new Error("newer-version");

    const str = (v: any, max = 4096) => (typeof v === "string" ? v : v == null ? "" : String(v)).slice(0, max);
    const num = (v: any) => Number.isFinite(Number(v)) ? Number(v) : 0;

    const folders: PortableFolder[] = (Array.isArray(raw.folders) ? raw.folders : [])
        .filter((f: any) => f && Number.isFinite(Number(f.id)))
        .map((f: any) => ({
            id: Number(f.id),
            parent: f.parent == null || !Number.isFinite(Number(f.parent)) ? null : Number(f.parent),
            name: str(f.name, 200) || "?",
            order: num(f.order),
            expanded: f.expanded !== false,
        }));
    const folderIds = new Set(folders.map(f => f.id));
    const mods: PortableMod[] = raw.mods
        .filter((m: any) => m && (typeof m.url === "string" || m.file))
        .map((m: any) => {
            const mod: PortableMod = {
                folder: m.folder != null && folderIds.has(Number(m.folder)) ? Number(m.folder) : null,
                order: num(m.order),
                enabled: m.enabled !== false,
                source: str(m.source, 40) || ModSourceType.Unknown,
                url: str(m.url),
                name: str(m.name, 300),
                originalName: str(m.originalName, 300),
            };
            if (m.nexusFile && Number(m.nexusFile.fileId) > 0) {
                mod.nexusFile = {fileId: Number(m.nexusFile.fileId), groupId: Number(m.nexusFile.groupId) || 0, name: str(m.nexusFile.name, 300)};
            }
            if (isLocalSource(mod.source)) {
                const path = str(m.file?.path) || mod.url;
                mod.file = {name: str(m.file?.name, 300) || fileNameOf(path), size: Math.max(0, num(m.file?.size)), path};
                mod.url = path;
            }
            if (!mod.name) mod.name = mod.file?.name || mod.originalName || mod.url;
            return mod;
        })
        .filter((m: PortableMod) => m.url || m.file?.name);

    return {
        format: PROFILE_FILE_FORMAT,
        version: num(raw.version) || 1,
        exportedAt: str(raw.exportedAt, 64),
        app: str(raw.app, 200),
        game: {name: str(raw.game?.name, 40), displayName: str(raw.game?.displayName, 100)},
        profile: {name: str(raw.profile?.name, 200), description: str(raw.profile?.description, 2000)},
        folders,
        mods,
    };
}

/** Whether a file looks like an exported profile (for dropped .json files) */
export function looksLikePortableProfile(text: string): boolean {
    return /"format"\s*:\s*"mintcat-profile"/.test(text.slice(0, 2000));
}

/** A free profile name based on `wanted` ("Main", "Main 2", …), at most PROFILE_NAME_MAX long */
export function freeProfileName(wanted: string, taken: string[]): string {
    const base = (wanted.trim() || "Imported").slice(0, PROFILE_NAME_MAX);
    const used = new Set(taken);
    if (!used.has(base)) return base;
    for (let n = 2; n < 1000; n++) {
        const suffix = ` ${n}`;
        const name = base.slice(0, PROFILE_NAME_MAX - suffix.length).trimEnd() + suffix;
        if (!used.has(name)) return name;
    }
    return base;
}

// ---------------------------------------------------------------------------------------------
// Planning an import

export type ImportItemState =
/** this computer has the mod already: it is put into the new profile as it is */
    | "known"
    /** added from its link */
    | "online"
    /** local: the file is at the same place */
    | "found"
    /** local: a file with that name was found somewhere else */
    | "foundElsewhere"
    /** local: not found, has to be copied over */
    | "missing";

export interface ImportItem {
    mod: PortableMod;
    state: ImportItemState;
    /** Local file to use */
    path?: string;
    /** This computer's mod, when it has it */
    modId?: number;
    /** The file found is not the size of the exported one (maybe another version) */
    sizeDiffers?: boolean;
    folderPath: string;
}

export interface ImportPlan {
    data: PortableProfile;
    items: ImportItem[];
    /** The profile is for another game than the one in use: its display name */
    otherGame?: string;
}

/** Among files with the right name, the one to use: same size first, else the only one */
export function pickFile(hits: { path: string; size: number }[], wantedSize: number): { path: string; sizeDiffers: boolean } | undefined {
    if (hits.length === 0) return undefined;
    if (wantedSize > 0) {
        const same = hits.find(h => h.size === wantedSize);
        if (same) return {path: same.path, sizeDiffers: false};
    }
    if (hits.length === 1) return {path: hits[0].path, sizeDiffers: wantedSize > 0 && hits[0].size !== wantedSize};
    return undefined;
}

async function sizeOf(path: string): Promise<number> {
    try {
        return (await stat(path)).size;
    } catch {
        return -1;
    }
}

async function isThere(path: string): Promise<boolean> {
    if (!path) return false;
    try {
        return await exists(path);
    } catch {
        return false;
    }
}

/**
 * This computer's local mods: which record uses which file (a local mod updated through Pak Hub
 * uses another file than the one it was added with), and the folders they are in (where copied
 * files are likely put)
 */
async function localModsHere(): Promise<{ byFile: Map<string, number>; folders: string[] }> {
    const modsApi = await StorageAPI.getMods();
    const byFile = new Map<string, number>();
    const byUrl = new Map<string, number>();
    const dirs = new Set<string>();
    for (const mod of await modsApi.getAllCompleteModData()) {
        if (mod.sourceType !== ModSourceType.Local || mod.modId == null) continue;
        const path = localModPath(mod);
        if (path && !byFile.has(path)) byFile.set(path, mod.modId);
        if (mod.url && !byUrl.has(mod.url)) byUrl.set(mod.url, mod.modId);
        const dir = parentDir(path);
        if (dir) dirs.add(dir);
    }
    for (const [url, id] of byUrl) if (!byFile.has(url)) byFile.set(url, id);
    const folders: string[] = [];
    for (const dir of dirs) if (await isThere(dir)) folders.push(dir);
    return {byFile, folders: folders.slice(0, 20)};
}

/** This computer's record for an online mod, if any */
async function knownOnlineMod(mod: PortableMod): Promise<number | undefined> {
    const modsApi = await StorageAPI.getMods();
    const byUrl = mod.url ? await modsApi.getModByUrl(mod.url) : null;
    if (byUrl?.modId != null) return byUrl.modId;
    const nameId = ModioApi.parseModLinks(mod.url);
    if (nameId) {
        const byName = await modsApi.getModByNameId(nameId, ModSourceType.Modio);
        if (byName?.modId != null) return byName.modId;
    }
    return undefined;
}

/**
 * What the import would do with each mod. `lookIn`: folders to search for local files that
 * aren't at their old place (besides that place and the folders of this computer's local mods).
 */
export async function planProfileImport(data: PortableProfile, lookIn: string[] = [], finder = new FileFinder()): Promise<ImportPlan> {
    const game = await (await StorageAPI.getGames()).getActiveGame();
    const otherGame = data.game.name && game?.name && data.game.name !== game.name
        ? (data.game.displayName || data.game.name) : undefined;
    const paths = folderPaths(data.folders);
    const here = await localModsHere().catch(() => ({byFile: new Map<string, number>(), folders: [] as string[]}));
    const roots = [...new Set([...lookIn, ...here.folders])];

    const items: ImportItem[] = [];
    for (const mod of modsInListOrder(data.mods, data.folders)) {
        const folderPath = mod.folder != null ? paths.get(mod.folder) ?? "" : "";
        if (!isLocalSource(mod.source)) {
            const modId = await knownOnlineMod(mod);
            items.push({mod, state: modId != null ? "known" : "online", modId, folderPath});
            continue;
        }
        const file = mod.file ?? {name: fileNameOf(mod.url), size: 0, path: mod.url};
        let path: string | undefined;
        let state: ImportItemState = "missing";
        let sizeDiffers = false;
        if (await isThere(file.path)) {
            path = file.path;
            state = "found";
            const size = await sizeOf(file.path);
            sizeDiffers = file.size > 0 && size >= 0 && size !== file.size;
        } else {
            const hits = await finder.findIn(roots, file.name);
            const near = hits.length === 0 ? await finder.find(file.path) : undefined;
            const candidates = near ? [near] : hits;
            const picked = pickFile(await Promise.all(candidates.map(async p => ({path: p, size: await sizeOf(p)}))), file.size);
            if (picked) {
                path = picked.path;
                state = "foundElsewhere";
                sizeDiffers = picked.sizeDiffers;
            }
        }
        items.push({mod, state, path, sizeDiffers, modId: path ? here.byFile.get(path) : undefined, folderPath});
    }
    return {data, items, otherGame};
}

/** Counts for the preview */
export function summarizePlan(plan: ImportPlan) {
    const count = (s: ImportItemState) => plan.items.filter(i => i.state === s).length;
    return {
        total: plan.items.length,
        known: count("known"),
        online: count("online"),
        found: count("found") + count("foundElsewhere"),
        missing: count("missing"),
        sizeDiffers: plan.items.filter(i => i.sizeDiffers).length,
    };
}

// ---------------------------------------------------------------------------------------------
// Running an import

export interface ProfileImportOptions {
    name: string;
    /** Add local mods whose file wasn't found, shown as missing until located */
    addMissing: boolean;
}

export interface ProfileImportResult {
    profileName: string;
    profileId?: number;
    /** New on this computer */
    added: number;
    /** Already on this computer */
    linked: number;
    /** Local mods added as missing (file names) */
    missingAdded: string[];
    /** Local mods left out: file not found */
    skipped: string[];
    brokenLinks: string[];
    failed: { item: string; reason: string }[];
    stopped: boolean;
}

/** How mods get added (replaced in tests) */
export interface ImportAdders {
    addFromUrl(profile: ProfileData, url: string, folderId: number): Promise<{ status: string; error?: string; mod?: CompleteModData }>;
    addFromPath(profile: ProfileData, path: string, folderId: number): Promise<{ status: string }>;
    /** Throws when mod.io can't be used now (login, network) */
    checkModio(url: string): Promise<void>;
}

export const defaultAdders: ImportAdders = {
    addFromUrl: (profile, url, folderId) => HomeService.forProfile(profile).addModFromUrl(url, folderId),
    addFromPath: (profile, path, folderId) => HomeService.forProfile(profile).addModFromPath(path, folderId),
    async checkModio(url) {
        const probe = await ModioApi.lookupModLink(url);
        if (probe.status === "error") throw new Error(t("mintImport.modioUnavailable", {reason: probe.message}));
    },
};

/** This computer's mod for an online link after adding it */
async function addedOnlineMod(mod: PortableMod, result: { mod?: CompleteModData }): Promise<number | undefined> {
    if (result.mod?.modId != null) return result.mod.modId;
    return knownOnlineMod(mod);
}

/**
 * Make the new profile and put the planned mods into it, one at a time in list order. Stops when
 * asked (what was added stays) or after several failures in a row with the same reason.
 */
export async function runProfileImport(
    plan: ImportPlan,
    options: ProfileImportOptions,
    onProgress: ImportProgress,
    shouldStop: () => boolean,
    adders: ImportAdders = defaultAdders,
): Promise<ProfileImportResult> {
    const name = options.name.trim();
    const result: ProfileImportResult = {
        profileName: name, added: 0, linked: 0, missingAdded: [], skipped: [], brokenLinks: [], failed: [], stopped: false,
    };
    if (plan.otherGame) throw new Error(t("profileTransfer.otherGame", {game: plan.otherGame}));
    if (!name) throw new Error(t("profile.nameEmpty"));

    const profiles = await StorageAPI.getProfiles();
    const modsApi = await StorageAPI.getMods();
    const active = await profiles.getActiveProfile();
    if (!active?.id) throw new Error("no active profile");
    if (await profiles.getProfileByName(name, active.gameId, active.userId)) throw new Error(t("Profile Already Exists"));

    // mod.io answers (login, network) before anything is made
    const firstModio = plan.items.find(i => i.state === "online" && ModioApi.parseModLinks(i.mod.url));
    if (firstModio) await adders.checkModio(firstModio.mod.url);

    const profile = await profiles.createProfile({
        name, displayName: name, gameId: active.gameId, userId: active.userId, isActive: false,
        description: plan.data.profile.description || "",
    });
    if (!profile?.id) throw new Error(t("error.createProfile"));
    result.profileId = profile.id;
    await logActivity('info', t("profileTransfer.started", {name}), plan.data.profile.name, 'import');

    // Folders, parents first
    const folderIds = new Map<number, number>();
    for (const folder of foldersInTreeOrder(plan.data.folders)) {
        const parent = folder.parent != null ? folderIds.get(folder.parent) : undefined;
        const made = await profiles.createFolder({
            profileId: profile.id,
            parentFolderId: parent,
            name: folder.name,
            folderType: "custom",
            sortOrder: folder.order,
            isExpanded: folder.expanded,
        });
        if (made?.id) folderIds.set(folder.id, made.id);
    }
    let fallbackFolder = [...folderIds.values()][0];
    const folderFor = async (mod: PortableMod): Promise<number> => {
        const mapped = mod.folder != null ? folderIds.get(mod.folder) : undefined;
        if (mapped != null) return mapped;
        if (fallbackFolder == null) {
            const made = await profiles.createFolder({
                profileId: profile.id!, parentFolderId: undefined, name: t("profileTransfer.defaultFolder"),
                folderType: "custom", sortOrder: 0, isExpanded: true,
            });
            if (!made?.id) throw new Error(t("error.createProfile"));
            fallbackFolder = made.id;
        }
        return fallbackFolder;
    };

    /** Give the mod its place, folder and on/off state from the file */
    const place = async (modId: number, mod: PortableMod, folderId: number) => {
        const entry = await profiles.getProfileMod(profile.id!, modId);
        if (entry?.id) {
            await profiles.updateProfileMod(entry.id, {parentFolderId: folderId, sortOrder: mod.order, isEnabled: mod.enabled});
        } else {
            await profiles.addModToProfile({
                profileId: profile.id!, modId, parentFolderId: folderId, sortOrder: mod.order, isEnabled: mod.enabled, usedVersion: "",
            });
        }
    };
    /** The name shown in the list, for mods new on this computer (adding names them `given`) */
    const keepName = async (modId: number, mod: PortableMod, given: string) => {
        if (mod.name && given && mod.name !== given) {
            await modsApi.updateMod(modId, {displayName: mod.name});
        }
    };

    let lastError = "";
    let sameErrors = 0;
    const noteError = (reason: string): boolean => {
        sameErrors = reason === lastError ? sameErrors + 1 : 1;
        lastError = reason;
        return sameErrors >= MAX_SAME_ERRORS;
    };

    const total = plan.items.length;
    for (let done = 0; done < total; done++) {
        if (shouldStop()) {
            result.stopped = true;
            break;
        }
        const item = plan.items[done];
        const mod = item.mod;
        const label = item.state === "online" || item.state === "known"
            ? (mod.name || mod.url.replace(/^https?:\/\/(www\.)?/, ""))
            : (mod.file?.name || fileNameOf(mod.url));
        onProgress(done, total, label);
        try {
            const folderId = await folderFor(mod);
            if (item.state === "known" && item.modId != null) {
                await place(item.modId, mod, folderId);
                result.linked++;
                continue;
            }
            if (item.state === "online" || item.state === "known") {
                if (mod.nexusFile && !(await knownOnlineMod(mod))) {
                    const parsed = NexusModsApi.parseModLinks(mod.url);
                    if (parsed && !(await NexusFileChoice.get(parsed.domain, parsed.modId))) {
                        await NexusFileChoice.set(parsed.domain, parsed.modId, mod.nexusFile);
                    }
                }
                let attempt = 0;
                for (; ;) {
                    let r: { status: string; error?: string; mod?: CompleteModData };
                    try {
                        r = await adders.addFromUrl(profile, mod.url, folderId);
                    } catch (e) {
                        r = {status: "error", error: e instanceof Error ? e.message : String(e)};
                    }
                    if (r.status === "error" && r.error && isRateLimited(r.error) && attempt < MAX_RETRIES) {
                        attempt++;
                        onProgress(done, total, t("mintImport.waiting"));
                        await sleep(20000 * attempt);
                        continue;
                    }
                    if (r.status === "added" || r.status === "exists") {
                        const modId = await addedOnlineMod(mod, r);
                        if (modId != null) {
                            await place(modId, mod, folderId);
                            if (r.status === "added" && mod.originalName) await keepName(modId, mod, mod.originalName);
                        }
                        if (r.status === "added") result.added++;
                        else result.linked++;
                    } else if (r.status === "error") {
                        result.failed.push({item: mod.name || mod.url, reason: r.error ?? ""});
                        await logActivity('error', t("mintImport.failed", {reason: r.error ?? ""}), mod.url, 'import');
                        if (noteError(r.error ?? "")) {
                            result.stopped = true;
                            return finish();
                        }
                    } else {
                        result.brokenLinks.push(mod.url);
                        await logActivity('error', t("mintImport.brokenLink"), mod.url, 'import');
                    }
                    break;
                }
                continue;
            }
            // local
            const fileName = mod.file?.name || fileNameOf(mod.url);
            if (item.path && await isThere(item.path)) {
                // this computer has a mod using that file: put it in as it is
                if (item.modId != null && await modsApi.getModById(item.modId)) {
                    await place(item.modId, mod, folderId);
                    result.linked++;
                    continue;
                }
                const before = await modsApi.getModByUrl(item.path);
                const r = await adders.addFromPath(profile, item.path, folderId);
                const after = await modsApi.getModByUrl(item.path);
                if (r.status === "missing" || after?.modId == null) {
                    result.skipped.push(fileName);
                    continue;
                }
                await place(after.modId, mod, folderId);
                if (!before) {
                    await keepName(after.modId, mod, fileNameOf(item.path));
                    result.added++;
                } else {
                    result.linked++;
                }
                continue;
            }
            if (!options.addMissing) {
                result.skipped.push(fileName);
                continue;
            }
            // Added with its old place: the list shows it as missing until it is located
            const oldPath = mod.file?.path || mod.url;
            const existing = await modsApi.getModByUrl(oldPath);
            let modId = existing?.modId ?? undefined;
            if (modId == null) {
                const saved = await ModService.addModFromPath(oldPath, fileName, profile.id, folderId);
                modId = saved.modId ?? undefined;
                if (modId == null) {
                    result.skipped.push(fileName);
                    continue;
                }
                if ((mod.file?.size ?? 0) > 0) {
                    await modsApi.upsertModDownload({modId, cachePath: oldPath, fileSize: mod.file!.size, downloadProgress: 100});
                }
                await keepName(modId, mod, fileName);
            }
            await modsApi.upsertModStatus({modId, isLocalNotFound: true});
            await place(modId, mod, folderId);
            result.missingAdded.push(fileName);
        } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            result.failed.push({item: mod.name || mod.url, reason});
            await logActivity('error', t("mintImport.failed", {reason}), mod.url, 'import');
        }
    }
    return finish();

    async function finish(): Promise<ProfileImportResult> {
        onProgress(total, total, "");
        await logActivity(result.failed.length + result.brokenLinks.length + result.skipped.length > 0 ? 'warning' : 'success',
            t("profileTransfer.summary", {
                name, added: result.added, linked: result.linked,
                missing: result.missingAdded.length + result.skipped.length,
                problems: result.failed.length + result.brokenLinks.length,
            }), undefined, 'import');
        return result;
    }
}
