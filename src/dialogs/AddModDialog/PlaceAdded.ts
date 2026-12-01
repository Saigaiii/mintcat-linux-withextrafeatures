/**
 * After an add: the added mods put where they were asked to go in their folders (see AddPosition).
 */
import type {EventPayload} from "@/events";
import {StorageAPI} from "@/storage";
import {ModioApi} from "@/apis/modio";
import {type AddPosition, orderWithAdded} from "@/dialogs/AddModDialog/AddPosition";

/** The Add Mod window's tabs (as in AddModDialog/index.tsx, without importing the window) */
const AddModType = {ONLINE: "online", LOCAL: "local", SUBSCRIBED: "subscribed"} as const;

/** This add's mods (their ids here) in the order they were listed, as far as they can be found */
export async function listedOrder(result: EventPayload<'add-mod-dialog-ok'>): Promise<number[]> {
    const modsApi = await StorageAPI.getMods();
    const ids: number[] = [];
    const push = (id: number | null | undefined) => {
        if (id != null && !ids.includes(id)) ids.push(id);
    };
    const local = result.localList ?? (result.addModType === AddModType.LOCAL ? result.list : []);
    const online = result.onlineList ?? (result.addModType === AddModType.ONLINE ? result.list : []);
    if (result.addModType === AddModType.SUBSCRIBED) {
        for (const info of result.modInfoList ?? []) push((await modsApi.getModByPlatformId(info.id, "Modio"))?.modId);
        return ids;
    }
    for (const path of local) push((await modsApi.getModByUrl(path))?.modId);
    for (const link of online) {
        const nameId = ModioApi.parseModLinks(link);
        const mod = (nameId ? await modsApi.getModByNameId(nameId, "Modio") : null) ?? await modsApi.getModByUrl(link);
        push(mod?.modId);
    }
    return ids;
}

/**
 * Put the mods this add brought into the list where they were asked to go in their folders:
 * in the order they were listed (others, like mods brought in as requirements, after them), at
 * the folder's end, its top, or above the chosen mod. Mods already in the list stay where they are.
 */
export async function placeAddedMods(before: { profileId: number; ids: Set<number> } | null, position: AddPosition,
                                     listed: () => Promise<number[]>): Promise<void> {
    if (!before) return;
    const profiles = await StorageAPI.getProfiles();
    const entries = await profiles.getProfileMods(before.profileId); // in their order
    const added = entries.filter(e => !before.ids.has(e.modId));
    if (added.length === 0) return;
    // (looked up only when something came in)
    const rank = new Map((await listed()).map((id, i) => [id, i]));
    const byId = new Map(entries.map(e => [e.modId, e]));
    const rows: Parameters<typeof profiles.addModsToProfile>[0] = [];
    for (const folderId of new Set(added.map(e => e.parentFolderId).filter((id): id is number => id != null))) {
        const inFolder = entries.filter(e => e.parentFolderId === folderId);
        const addedHere = inFolder
            .map((e, i) => ({id: e.modId, i, listed: rank.get(e.modId)}))
            .filter(x => !before.ids.has(x.id))
            .sort((a, b) => (a.listed ?? Number.MAX_SAFE_INTEGER) - (b.listed ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
            .map(x => x.id);
        const others = inFolder.filter(e => before.ids.has(e.modId)).map(e => e.modId);
        orderWithAdded(others, addedHere, position, folderId).forEach((modId, sortOrder) => {
            const e = byId.get(modId)!;
            if (e.sortOrder === sortOrder) return;
            rows.push({
                profileId: before.profileId, modId, parentFolderId: folderId, sortOrder,
                isEnabled: e.isEnabled ?? true, usedVersion: e.usedVersion ?? "",
            });
        });
    }
    await profiles.addModsToProfile(rows);
}
