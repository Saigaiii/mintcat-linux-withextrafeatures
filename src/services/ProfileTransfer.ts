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
import type {ModInfo} from "@/apis/modio/ModInfo";
import {RepositoryUpdates, type RepositoryLink} from "@/services/RepositoryUpdates";
import {
    normalizeRepositoryUrl, RepositoryStore, safeFolderName, SUGGESTED_REPOSITORIES,
    type ModRepository, type RepositoryGame, type RepositoryModDetail,
} from "@/apis/repositories";
import {asyncPoolAll} from "@/utils/AsyncPool";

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
    /** mod.io's id of the mod (found by it when its link changed) */
    platformId?: number;
    /** Local mods */
    file?: PortableFile;
    /** Local mods from Pak Hub: the post it came from (for its update check, or to download it again) */
    pakHub?: PortablePakHub;
}

/** A Pak Hub link in a profile file: the post, and the site it is on (site ids differ between computers) */
export interface PortablePakHub extends RepositoryLink {
    baseUrl?: string;
    siteName?: string;
    siteGame?: RepositoryGame;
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

/** What MINTCAT takes as a local mod (as in Add Mod → Local) */
export function isModFileName(name: string): boolean {
    return /\.(pak|zip)$/i.test(name.trim());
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
            const link = await RepositoryUpdates.getLink(mod).catch(() => undefined);
            if (link) {
                const site = await RepositoryStore.get(link.repoId).catch(() => undefined);
                item.pakHub = {...link, ...(site ? {baseUrl: site.baseUrl, siteName: site.name, siteGame: site.game} : {})};
            }
        } else if (mod.sourceType === ModSourceType.Modio && mod.platformId > 0) {
            item.platformId = mod.platformId;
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
            if (Number(m.platformId) > 0) mod.platformId = Number(m.platformId);
            if (m.nexusFile && Number(m.nexusFile.fileId) > 0) {
                mod.nexusFile = {fileId: Number(m.nexusFile.fileId), groupId: Number(m.nexusFile.groupId) || 0, name: str(m.nexusFile.name, 300)};
            }
            if (isLocalSource(mod.source)) {
                const hub = m.pakHub;
                // the post's name becomes a folder name when downloading: only plain names
                if (hub && typeof hub.repoId === "string" && typeof hub.slug === "string" && typeof hub.filename === "string" && hub.repoId
                    && safeFolderName(hub.slug) && isModFileName(hub.filename)) {
                    mod.pakHub = {
                        repoId: str(hub.repoId, 200), slug: str(hub.slug, 300), filename: str(hub.filename, 300),
                        ...(typeof hub.postedAt === "string" ? {postedAt: str(hub.postedAt, 64)} : {}),
                        ...(Number(hub.sizeBytes) > 0 ? {sizeBytes: Number(hub.sizeBytes)} : {}),
                        ...(typeof hub.baseUrl === "string" && /^https?:\/\//i.test(hub.baseUrl) ? {baseUrl: str(hub.baseUrl, 300)} : {}),
                        ...(typeof hub.siteName === "string" ? {siteName: str(hub.siteName, 100)} : {}),
                        ...(hub.siteGame === "drg" || hub.siteGame === "rc" ? {siteGame: hub.siteGame} : {}),
                        via: "added",
                    };
                }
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
    | "missing"
    /** local: not found, downloaded again from the Pak Hub post it came from */
    | "download";

/** The Pak Hub style site a local mod came from, on this computer */
export interface ImportSite {
    /** Its id here; none when it isn't one of this computer's mod sites yet */
    id?: string;
    name: string;
    baseUrl: string;
    game: RepositoryGame;
}

export interface ImportItem {
    mod: PortableMod;
    state: ImportItemState;
    /** Local file to use */
    path?: string;
    /** This computer's mod, when it has it */
    modId?: number;
    /** The file found is not the size of the exported one (maybe another version) */
    sizeDiffers?: boolean;
    /** Not a .pak/.zip: never looked for or added (a profile file can't make MINTCAT use other files) */
    notModFile?: boolean;
    /** Local mods from Pak Hub: the site here (only sites you added, or the ones MINTCAT suggests) */
    site?: ImportSite;
    folderPath: string;
}

function sameSite(a: string, b: string): boolean {
    try {
        return normalizeRepositoryUrl(a).toLowerCase() === normalizeRepositoryUrl(b).toLowerCase();
    } catch {
        return false;
    }
}

/**
 * The site a Pak Hub link points at, on this computer: one of your mod sites, or a site MINTCAT
 * suggests (added when importing). Other sites aren't used: a profile file can't make MINTCAT
 * download from anywhere it names.
 */
export function siteFor(hub: PortablePakHub, sites: ModRepository[]): ImportSite | undefined {
    if (hub.baseUrl) {
        const mine = sites.find(r => sameSite(r.baseUrl, hub.baseUrl!));
        if (mine) return {id: mine.id, name: mine.name, baseUrl: mine.baseUrl, game: mine.game};
        const suggested = SUGGESTED_REPOSITORIES.find(r => sameSite(r.url, hub.baseUrl!));
        if (suggested) return {name: suggested.name, baseUrl: suggested.url, game: hub.siteGame ?? suggested.game};
        return undefined;
    }
    // files from build 38 name the site only by its id
    const byId = sites.find(r => r.id === hub.repoId);
    return byId ? {id: byId.id, name: byId.name, baseUrl: byId.baseUrl, game: byId.game} : undefined;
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

/** This computer's mods, read once: by link, mod.io mods by name id and id, local mods by file */
interface ModsHere {
    byUrl: Map<string, number>;
    modioByName: Map<string, number>;
    modioById: Map<number, number>;
    /** a local mod updated through Pak Hub uses another file than the one it was added with */
    localByFile: Map<string, number>;
    /** Folders of the local mods (where copied files are likely put) */
    localFolders: string[];
}

async function modsHere(): Promise<ModsHere> {
    const modsApi = await StorageAPI.getMods();
    const here: ModsHere = {byUrl: new Map(), modioByName: new Map(), modioById: new Map(), localByFile: new Map(), localFolders: []};
    const localByUrl = new Map<string, number>();
    const dirs = new Set<string>();
    for (const mod of await modsApi.getAllCompleteModData()) {
        if (mod.modId == null) continue;
        if (mod.url && !here.byUrl.has(mod.url)) here.byUrl.set(mod.url, mod.modId);
        if (mod.sourceType === ModSourceType.Modio) {
            if (mod.nameId && !here.modioByName.has(mod.nameId)) here.modioByName.set(mod.nameId, mod.modId);
            if (mod.platformId > 0 && !here.modioById.has(mod.platformId)) here.modioById.set(mod.platformId, mod.modId);
        }
        if (mod.sourceType !== ModSourceType.Local) continue;
        const path = localModPath(mod);
        if (path && !here.localByFile.has(path)) here.localByFile.set(path, mod.modId);
        if (mod.url && !localByUrl.has(mod.url)) localByUrl.set(mod.url, mod.modId);
        const dir = parentDir(path);
        if (dir) dirs.add(dir);
    }
    for (const [url, id] of localByUrl) if (!here.localByFile.has(url)) here.localByFile.set(url, id);
    for (const dir of dirs) if (await isThere(dir)) here.localFolders.push(dir);
    here.localFolders = here.localFolders.slice(0, 20);
    return here;
}

/** This computer's record for an online mod, if any */
function knownOnline(mod: PortableMod, here: ModsHere): number | undefined {
    const byUrl = mod.url ? here.byUrl.get(mod.url) : undefined;
    if (byUrl != null) return byUrl;
    const nameId = ModioApi.parseModLinks(mod.url);
    if (nameId && here.modioByName.has(nameId)) return here.modioByName.get(nameId);
    if (mod.source === ModSourceType.Modio && mod.platformId && here.modioById.has(mod.platformId)) return here.modioById.get(mod.platformId);
    return undefined;
}

/** The same, from the database (it changes while importing) */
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
    const here = await modsHere();
    const roots = [...new Set([...lookIn, ...here.localFolders])];
    const sites = data.mods.some(m => m.pakHub) ? await RepositoryStore.list().catch(() => [] as ModRepository[]) : [];

    const items: ImportItem[] = [];
    for (const mod of modsInListOrder(data.mods, data.folders)) {
        const folderPath = mod.folder != null ? paths.get(mod.folder) ?? "" : "";
        if (!isLocalSource(mod.source)) {
            const modId = knownOnline(mod, here);
            items.push({mod, state: modId != null ? "known" : "online", modId, folderPath});
            continue;
        }
        const file = mod.file ?? {name: fileNameOf(mod.url), size: 0, path: mod.url};
        if (!isModFileName(file.name) || !isModFileName(file.path)) {
            items.push({mod, state: "missing", notModFile: true, folderPath});
            continue;
        }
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
        const site = mod.pakHub ? siteFor(mod.pakHub, sites) : undefined;
        if (state === "missing" && site) state = "download";
        items.push({mod, state, path, sizeDiffers, modId: path ? here.localByFile.get(path) : undefined, site, folderPath});
    }
    return {data, items, otherGame};
}

/** Counts for the preview */
export function summarizePlan(plan: ImportPlan) {
    const count = (s: ImportItemState) => plan.items.filter(i => i.state === s && !i.notModFile).length;
    return {
        total: plan.items.length,
        known: count("known"),
        online: count("online"),
        found: count("found") + count("foundElsewhere"),
        missing: count("missing"),
        /** Local files downloaded again from Pak Hub */
        download: count("download"),
        /** Pak Hub style sites added to this computer's mod sites for those */
        newSites: [...new Set(plan.items.filter(i => i.state === "download" && i.site && !i.site.id).map(i => i.site!.name))],
        /** Entries that aren't .pak/.zip files: left out */
        ignored: plan.items.filter(i => i.notModFile).length,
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
    /** Entries left out: not .pak/.zip files */
    ignored: string[];
    /** Local files downloaded again from Pak Hub */
    downloaded: string[];
    /** ... and the ones that couldn't be */
    downloadFailed: { item: string; reason: string }[];
    brokenLinks: string[];
    failed: { item: string; reason: string }[];
    stopped: boolean;
}

/** How mods get added (replaced in tests) */
export interface ImportAdders {
    addFromUrl(profile: ProfileData, url: string, folderId: number): Promise<{ status: string; error?: string; mod?: CompleteModData }>;
    addFromPath(profile: ProfileData, path: string, folderId: number): Promise<{ status: string }>;
    /** mod.io's infos for these mods (by link name, else by id); throws when mod.io can't be used now */
    lookupModio(nameIds: string[], ids: number[]): Promise<ModInfo[]>;
    /** Save a mod.io mod (looked up) into the profile; its id here */
    addModio(profile: ProfileData, info: ModInfo, folderId: number): Promise<number | undefined>;
    /** Remember the Pak Hub post a local mod came from (when it has no link here yet) */
    linkPakHub(modId: number, link: RepositoryLink): Promise<void>;
    /** Add a site to this computer's mod sites; its id */
    addSite(site: ImportSite): Promise<string>;
    /** Download a linked local mod's file again (`posts`: posts already read in this import) */
    downloadAgain(modId: number, posts: Map<string, Promise<RepositoryModDetail>>): Promise<{ status: 'ok'; newer: boolean } | { status: 'notLinked' | 'gone' }>;
}

export const defaultAdders: ImportAdders = {
    addFromUrl: (profile, url, folderId) => HomeService.forProfile(profile).addModFromUrl(url, folderId),
    addFromPath: (profile, path, folderId) => HomeService.forProfile(profile).addModFromPath(path, folderId),
    async lookupModio(nameIds, ids) {
        const found = await ModioApi.getModInfoByNameListQuiet(nameIds);
        const seen = new Set(found.map(i => i.id));
        const rest = ids.filter(id => !seen.has(id));
        return rest.length > 0 ? [...found, ...await ModioApi.getModInfoByIdListQuiet(rest)] : found;
    },
    async addModio(profile, info, folderId) {
        return (await ModService.addModFromModio(info, profile.id!, folderId)).modId ?? undefined;
    },
    async linkPakHub(modId, link) {
        // a link made on this computer stays
        if (!(await RepositoryUpdates.getLink({modId} as CompleteModData))) await RepositoryUpdates.setLink(modId, link);
    },
    async addSite(site) {
        try {
            return (await RepositoryStore.add({name: site.name, url: site.baseUrl, game: site.game})).id;
        } catch (e) {
            const same = (await RepositoryStore.list()).find(r => sameSite(r.baseUrl, site.baseUrl));
            if (same) return same.id;
            throw e;
        }
    },
    async downloadAgain(modId, posts) {
        const mod = await (await StorageAPI.getMods()).getCompleteModData(modId);
        if (!mod) return {status: 'notLinked'};
        return RepositoryUpdates.downloadAgain(mod, posts);
    },
};

/**
 * mod.io's infos for the mod.io mods this computer doesn't have, by their link name: a few
 * requests for the whole profile instead of one or two per mod. Waits and tries again when
 * mod.io says to slow down; throws when it can't be used (offline, login).
 */
async function lookUpModioMods(items: ImportItem[], adders: ImportAdders, onWait: () => void): Promise<Map<string, ModInfo>> {
    const wanted = items.filter(i => i.state === "online")
        .map(i => ({nameId: ModioApi.parseModLinks(i.mod.url), id: i.mod.platformId}))
        .filter((w): w is { nameId: string; id: number | undefined } => !!w.nameId);
    const byName = new Map<string, ModInfo>();
    if (wanted.length === 0) return byName;
    for (let attempt = 0; ; attempt++) {
        try {
            const infos = await adders.lookupModio(wanted.map(w => w.nameId), wanted.map(w => w.id ?? 0).filter(id => id > 0));
            const byId = new Map(infos.map(i => [i.id, i]));
            for (const info of infos) if (info.name_id) byName.set(info.name_id, info);
            // a mod whose link changed: found by its id, kept under the link the file has
            for (const w of wanted) {
                if (!byName.has(w.nameId) && w.id && byId.has(w.id)) byName.set(w.nameId, byId.get(w.id)!);
            }
            return byName;
        } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            if (isRateLimited(reason) && attempt < MAX_RETRIES) {
                onWait();
                await sleep(20000 * (attempt + 1));
                continue;
            }
            throw new Error(t("mintImport.modioUnavailable", {reason}));
        }
    }
}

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
        profileName: name, added: 0, linked: 0, missingAdded: [], skipped: [], ignored: [], downloaded: [], downloadFailed: [],
        brokenLinks: [], failed: [], stopped: false,
    };
    if (plan.otherGame) throw new Error(t("profileTransfer.otherGame", {game: plan.otherGame}));
    if (!name) throw new Error(t("profile.nameEmpty"));

    const profiles = await StorageAPI.getProfiles();
    const modsApi = await StorageAPI.getMods();
    const active = await profiles.getActiveProfile();
    if (!active?.id) throw new Error("no active profile");
    if (await profiles.getProfileByName(name, active.gameId, active.userId)) throw new Error(t("Profile Already Exists"));

    // mod.io answers (login, network) before anything is made
    const total = plan.items.length;
    const modioInfo = await lookUpModioMods(plan.items, adders, () => onProgress(0, total, t("mintImport.waiting")));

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
    // Mods outside any folder (or in one that couldn't be made) go into the first folder
    let fallbackFolder = [...folderIds.values()][0];
    if (fallbackFolder == null) {
        const made = await profiles.createFolder({
            profileId: profile.id, parentFolderId: undefined, name: t("profileTransfer.defaultFolder") || "Mods",
            folderType: "custom", sortOrder: 0, isExpanded: true,
        });
        if (!made?.id) throw new Error(t("error.createProfile"));
        fallbackFolder = made.id;
    }
    const folderFor = (mod: PortableMod): number =>
        (mod.folder != null ? folderIds.get(mod.folder) : undefined) ?? fallbackFolder;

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

    /** The Pak Hub post a local mod came from, when this computer has no link for it */
    const keepPakHub = async (modId: number, item: ImportItem, addSite = false) => {
        const hub = item.mod.pakHub;
        if (!hub || !item.site) return;
        try {
            const repoId = item.site.id ?? (addSite ? await siteIdFor(item.site) : undefined);
            if (!repoId) return;
            const {baseUrl: _b, siteName: _n, siteGame: _g, ...link} = hub;
            await adders.linkPakHub(modId, {...link, repoId, via: "added"});
        } catch (e) {
            console.warn('[ProfileTransfer] Pak Hub link not kept', e);
            if (addSite) throw e;
        }
    };
    /** Sites added while importing, by address */
    const addedSites = new Map<string, Promise<string>>();
    const siteIdFor = (site: ImportSite): Promise<string> => {
        const key = site.baseUrl.toLowerCase();
        let pending = addedSites.get(key);
        if (!pending) {
            pending = adders.addSite(site);
            addedSites.set(key, pending);
        }
        return pending;
    };

    // Mods this computer has: into the profile together, before the rest (a mod added later
    // as another's requirement then finds itself in place already)
    const handled = new Set<ImportItem>();
    const reuse = plan.items.filter(i => i.modId != null && (i.state === "known" || ((i.state === "found" || i.state === "foundElsewhere") && i.path)));
    const stillHere = new Set((await modsApi.getBatchCompleteModDataOptimized(reuse.map(i => i.modId!)))
        .map((m: CompleteModData) => m.modId));
    const rows: Parameters<typeof profiles.addModsToProfile>[0] = [];
    for (const item of reuse) {
        if (!stillHere.has(item.modId!)) continue;
        rows.push({
            profileId: profile.id, modId: item.modId!, parentFolderId: folderFor(item.mod),
            sortOrder: item.mod.order, isEnabled: item.mod.enabled, usedVersion: "",
        });
        handled.add(item);
    }
    await profiles.addModsToProfile(rows);
    result.linked += handled.size;
    for (const item of handled) if (item.mod.pakHub) await keepPakHub(item.modId!, item);

    /**
     * A local mod whose file isn't here, with its old place: the list shows it as missing until
     * its file is located (or downloaded). Its id, or undefined when it couldn't be saved.
     */
    const addAsMissing = async (mod: PortableMod, fileName: string, folderId: number): Promise<number | undefined> => {
        const oldPath = mod.file?.path || mod.url;
        const existing = await modsApi.getModByUrl(oldPath);
        let modId = existing?.modId ?? undefined;
        if (modId == null) {
            const saved = await ModService.addModFromPath(oldPath, fileName, profile.id!, folderId);
            modId = saved.modId ?? undefined;
            if (modId == null) return undefined;
            if ((mod.file?.size ?? 0) > 0) {
                await modsApi.upsertModDownload({modId, cachePath: oldPath, fileSize: mod.file!.size, downloadProgress: 100});
            }
            await keepName(modId, mod, fileName);
        }
        await modsApi.upsertModStatus({modId, isLocalNotFound: true});
        await place(modId, mod, folderId);
        return modId;
    };

    /** Pak Hub mods to download once the list is made, 3 at a time */
    type Download = { modId: number; fileName: string; slug?: string };
    const downloads: Download[] = [];
    const steps = plan.items.length + plan.items.filter(i => i.state === "download").length;
    /** Not downloaded: listed; kept as missing (to download or locate later) or left out */
    const notDownloaded = async (d: Download, reason: string | null) => {
        if (reason !== null) {
            result.downloadFailed.push({item: d.fileName, reason});
            await logActivity('error', t("repo.downloadFailed", {name: d.fileName, reason}), d.slug, 'import');
        }
        if (options.addMissing) {
            result.missingAdded.push(d.fileName);
        } else {
            await profiles.removeModFromProfile(profile.id!, d.modId);
            result.skipped.push(d.fileName);
        }
    };
    const runDownloads = async () => {
        const posts = new Map<string, Promise<RepositoryModDetail>>();
        let started = 0;
        await asyncPoolAll(downloads, async (d) => {
            // stopped: the rest stay missing (Download again in Clear missing local mods)
            if (shouldStop()) {
                result.stopped = true;
                await notDownloaded(d, null);
                return;
            }
            onProgress(plan.items.length + started++, steps, t("profileTransfer.downloading", {name: d.fileName}));
            try {
                const r = await adders.downloadAgain(d.modId, posts);
                if (r.status !== "ok") throw new Error(t(r.status === "gone" ? "profileTransfer.pakHubGone" : "profileTransfer.pakHubNoLink"));
                result.downloaded.push(r.newer ? t("profileTransfer.newerUpload", {name: d.fileName}) : d.fileName);
                result.added++;
            } catch (e) {
                await notDownloaded(d, e instanceof Error ? e.message : String(e));
            }
        }, 3);
    };
    /** After the list: the downloads (none when stopped: those stay missing), then the summary */
    const endRun = async (): Promise<ProfileImportResult> => {
        if (result.stopped) {
            for (const d of downloads) await notDownloaded(d, null);
        } else {
            await runDownloads();
        }
        return finish();
    };

    let lastError = "";
    let sameErrors = 0;
    const noteError = (reason: string): boolean => {
        sameErrors = reason === lastError ? sameErrors + 1 : 1;
        lastError = reason;
        return sameErrors >= MAX_SAME_ERRORS;
    };

    for (let done = 0; done < total; done++) {
        const item = plan.items[done];
        if (handled.has(item)) continue;
        if (shouldStop()) {
            result.stopped = true;
            break;
        }
        const mod = item.mod;
        const label = item.state === "online" || item.state === "known"
            ? (mod.name || mod.url.replace(/^https?:\/\/(www\.)?/, ""))
            : (mod.file?.name || fileNameOf(mod.url));
        onProgress(done, steps, label);
        try {
            const folderId = folderFor(mod);
            if (item.notModFile) {
                result.ignored.push(mod.file?.name || fileNameOf(mod.url));
                continue;
            }
            if (item.state === "known" && item.modId != null && await modsApi.getModById(item.modId)) {
                await place(item.modId, mod, folderId);
                result.linked++;
                continue;
            }
            const info = modioInfo.get(ModioApi.parseModLinks(mod.url) ?? "");
            if (info && (item.state === "online" || item.state === "known")) {
                const existing = await modsApi.getModByPlatformId(info.id, ModSourceType.Modio);
                if (existing?.modId != null) {
                    await place(existing.modId, mod, folderId);
                    result.linked++;
                } else {
                    const modId = await adders.addModio(profile, info, folderId);
                    if (modId == null) throw new Error(t("profileTransfer.notSaved"));
                    await place(modId, mod, folderId);
                    if (mod.originalName) await keepName(modId, mod, mod.originalName);
                    result.added++;
                    await logActivity('success', t("mintImport.added", {name: mod.name || mod.url}), mod.url, 'import');
                }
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
                        onProgress(done, steps, t("mintImport.waiting"));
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
                            return endRun();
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
                const before = await modsApi.getModByUrl(item.path);
                const r = await adders.addFromPath(profile, item.path, folderId);
                const after = await modsApi.getModByUrl(item.path);
                if (r.status === "missing" || after?.modId == null) {
                    result.skipped.push(fileName);
                    continue;
                }
                await place(after.modId, mod, folderId);
                await keepPakHub(after.modId, item);
                if (!before) {
                    await keepName(after.modId, mod, fileNameOf(item.path));
                    result.added++;
                } else {
                    result.linked++;
                }
                continue;
            }
            if (item.state === "download") {
                // In the list (as missing) now, so it keeps its place; downloaded after the rest
                const modId = await addAsMissing(mod, fileName, folderId);
                if (modId == null) {
                    result.skipped.push(fileName);
                    continue;
                }
                try {
                    await keepPakHub(modId, item, true);
                    downloads.push({modId, fileName, slug: mod.pakHub?.slug});
                } catch (e) {
                    await notDownloaded({modId, fileName, slug: mod.pakHub?.slug}, e instanceof Error ? e.message : String(e));
                }
                continue;
            }
            if (!options.addMissing) {
                result.skipped.push(fileName);
                continue;
            }
            const modId = await addAsMissing(mod, fileName, folderId);
            if (modId == null) {
                result.skipped.push(fileName);
                continue;
            }
            await keepPakHub(modId, item);
            result.missingAdded.push(fileName);
        } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            result.failed.push({item: mod.name || mod.url, reason});
            await logActivity('error', t("mintImport.failed", {reason}), mod.url, 'import');
        }
    }
    return endRun();

    async function finish(): Promise<ProfileImportResult> {
        onProgress(steps, steps, "");
        await logActivity(result.failed.length + result.brokenLinks.length + result.skipped.length > 0 ? 'warning' : 'success',
            t("profileTransfer.summary", {
                name, added: result.added, linked: result.linked,
                missing: result.missingAdded.length + result.skipped.length,
                problems: result.failed.length + result.brokenLinks.length,
            }), undefined, 'import');
        return result;
    }
}
