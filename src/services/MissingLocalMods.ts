/**
 * "Clear missing local mods": which local mods of the list in use have no file on the drive any
 * more, checked on disk when asked (not the remembered state), so they can be shown before
 * anything is removed. Removing only takes them off this profile's list; no file is touched.
 */
import {exists} from "@tauri-apps/plugin-fs";
import {t} from "i18next";
import {StorageAPI} from "@/storage";
import {ModSourceType} from "@/models/mod/types";
import {ModUpdateService} from "@/services/ModUpdateService";
import {fileNameOf, localModPath} from "@/services/LocalModRelocation";
import {describeFolders} from "@/services/MintImport";
import {foldersInTreeOrder} from "@/services/ProfileTransfer";
import {logActivity} from "@/services/ActivityLog";
import {RepositoryUpdates} from "@/services/RepositoryUpdates";
import {RepositoryStore} from "@/apis/repositories";

export type MissingLocalMod = {
    modId: number;
    /** As shown in the list */
    name: string;
    /** Where its file was */
    path: string;
    /** Folder path in the list ("QoL / HUD") */
    folder: string;
    enabled: boolean;
    /** Bytes, when known (0: not known) */
    size: number;
    /** It came from this Pak Hub style site, so it can be downloaded again */
    pakHub?: string;
};

/** The site a local mod's Pak Hub link points at, when that site is still one of yours */
async function pakHubSite(mod: Parameters<typeof RepositoryUpdates.getLink>[0]): Promise<string | undefined> {
    try {
        const link = await RepositoryUpdates.getLink(mod);
        return link ? (await RepositoryStore.get(link.repoId))?.name : undefined;
    } catch {
        return undefined;
    }
}

async function fileThere(path: string): Promise<boolean> {
    if (!path) return false;
    try {
        return await exists(path);
    } catch {
        return false;
    }
}

/** The active profile's local mods whose file isn't there now, in list order */
export async function findMissingLocalMods(): Promise<MissingLocalMod[]> {
    const profiles = await StorageAPI.getProfiles();
    const modsApi = await StorageAPI.getMods();
    const profile = await profiles.getActiveProfile();
    if (!profile?.id) return [];
    const entries = await profiles.getProfileMods(profile.id);
    const mods = (await modsApi.getBatchCompleteModDataOptimized(entries.map(e => e.modId!)))
        .filter(m => m.sourceType === ModSourceType.Local && m.modId != null);
    if (mods.length === 0) return [];

    // The list's "missing" marks follow what is found now
    await ModUpdateService.batchCheckLocalModCache(mods).catch(e => console.warn('[MissingLocalMods] status not updated', e));

    const rawFolders = await profiles.getProfileFolders(profile.id);
    const folderPath = new Map(describeFolders(rawFolders).map(f => [f.id, f.path]));
    const folderRank = new Map(foldersInTreeOrder(rawFolders.filter(f => f.id != null)
        .map(f => ({id: f.id!, parent: f.parentFolderId ?? null, order: f.sortOrder ?? 0})))
        .map((f, i) => [f.id, i]));
    const entryOf = new Map(entries.map(e => [e.modId, e]));

    const checked = await Promise.all(mods.map(async m => ({mod: m, there: await fileThere(localModPath(m))})));
    const missing = checked.filter(c => !c.there).map(c => c.mod);
    const sites = new Map(await Promise.all(missing.map(async m => [m.modId!, await pakHubSite(m)] as const)));
    return missing
        .map(mod => {
            const entry = entryOf.get(mod.modId!);
            const path = localModPath(mod);
            return {
                modId: mod.modId!,
                name: mod.displayName || mod.originalName || fileNameOf(path),
                path,
                folder: entry?.parentFolderId != null ? folderPath.get(entry.parentFolderId) ?? "" : "",
                enabled: entry?.isEnabled ?? true,
                size: mod.download?.fileSize ?? 0,
                pakHub: sites.get(mod.modId!),
                rank: entry?.parentFolderId != null ? folderRank.get(entry.parentFolderId) ?? 0 : -1,
                order: entry?.sortOrder ?? 0,
            };
        })
        .sort((a, b) => a.rank - b.rank || a.order - b.order)
        .map(({rank: _rank, order: _order, ...m}) => m);
}

/**
 * Take these mods off the active profile's list, if their file is still missing (one that came
 * back since the check is kept). Returns the ones removed.
 */
export async function removeMissingLocalMods(mods: MissingLocalMod[]): Promise<MissingLocalMod[]> {
    const profiles = await StorageAPI.getProfiles();
    const profile = await profiles.getActiveProfile();
    if (!profile?.id || mods.length === 0) return [];
    const still: MissingLocalMod[] = [];
    for (const mod of mods) {
        if (!(await fileThere(mod.path))) still.push(mod);
    }
    if (still.length === 0) return [];
    await profiles.removeModsFromProfile(profile.id, still.map(m => m.modId));
    for (const mod of still) {
        await logActivity('info', t("missingLocal.removedOne", {name: mod.name}), mod.path, 'list');
    }
    await logActivity('info', t("log.list.cleanedMissing", {count: still.length}), undefined, 'list');
    return still;
}
