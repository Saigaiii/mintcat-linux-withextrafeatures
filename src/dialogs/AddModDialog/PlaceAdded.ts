/**
 * After an add: each added mod put where it was asked to go in its folder (see AddPosition).
 */
import type {EventPayload} from "@/events";
import {StorageAPI} from "@/storage";
import {ModioApi} from "@/apis/modio";
import {type AddPosition, orderWithPlaced} from "@/dialogs/AddModDialog/AddPosition";

/** The Add Mod window's tabs (as in AddModDialog/index.tsx, without importing the window) */
const AddModType = {ONLINE: "online", LOCAL: "local", SUBSCRIBED: "subscribed"} as const;

/** A mod this add brought in, with where it was asked to go */
export interface ListedAdd {
    modId: number;
    position: AddPosition;
}

/**
 * This add's mods (their ids here) in the order they were listed, with the place chosen for each
 * (none chosen: the end), as far as they can be found. A mod listed twice counts once (first).
 */
export async function listedMods(result: EventPayload<'add-mod-dialog-ok'>): Promise<ListedAdd[]> {
    const modsApi = await StorageAPI.getMods();
    const listed: ListedAdd[] = [];
    const seen = new Set<number>();
    const push = (id: number | null | undefined, position: AddPosition | undefined) => {
        if (id == null || seen.has(id)) return;
        seen.add(id);
        listed.push({modId: id, position: position ?? {at: "end"}});
    };
    const local = result.localList ?? (result.addModType === AddModType.LOCAL ? result.list : []);
    const online = result.onlineList ?? (result.addModType === AddModType.ONLINE ? result.list : []);
    if (result.addModType === AddModType.SUBSCRIBED) {
        for (const info of result.modInfoList ?? []) {
            push((await modsApi.getModByPlatformId(info.id, "Modio"))?.modId, result.subscribedPositions?.[String(info.id)]);
        }
        return listed;
    }
    for (const path of local) push((await modsApi.getModByUrl(path))?.modId, result.localPositions?.[path]);
    for (const link of online) {
        const nameId = ModioApi.parseModLinks(link);
        const mod = (nameId ? await modsApi.getModByNameId(nameId, "Modio") : null) ?? await modsApi.getModByUrl(link);
        push(mod?.modId, result.onlinePositions?.[link]);
    }
    return listed;
}

/**
 * Put the mods this add brought into the list where they were asked to go in their folders:
 * each at its folder's end, its top, or above the mod chosen for it; mods going to the same spot
 * in the order they were listed (others, like mods brought in as requirements, at the end after
 * them). Mods already in the list stay where they are.
 */
export async function placeAddedMods(before: { profileId: number; ids: Set<number> } | null,
                                     listed: () => Promise<ListedAdd[]>): Promise<void> {
    if (!before) return;
    const profiles = await StorageAPI.getProfiles();
    const entries = await profiles.getProfileMods(before.profileId); // in their order
    const added = entries.filter(e => !before.ids.has(e.modId));
    if (added.length === 0) return;
    // (looked up only when something came in)
    const chosen = await listed();
    const rank = new Map(chosen.map((m, i) => [m.modId, i]));
    const positionOf = new Map(chosen.map(m => [m.modId, m.position]));
    const byId = new Map(entries.map(e => [e.modId, e]));
    const rows: Parameters<typeof profiles.addModsToProfile>[0] = [];
    for (const folderId of new Set(added.map(e => e.parentFolderId).filter((id): id is number => id != null))) {
        const inFolder = entries.filter(e => e.parentFolderId === folderId);
        const addedHere = inFolder
            .map((e, i) => ({id: e.modId, i, listed: rank.get(e.modId)}))
            .filter(x => !before.ids.has(x.id))
            .sort((a, b) => (a.listed ?? Number.MAX_SAFE_INTEGER) - (b.listed ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
            .map(x => ({modId: x.id, position: positionOf.get(x.id) ?? {at: "end" as const}}));
        const others = inFolder.filter(e => before.ids.has(e.modId)).map(e => e.modId);
        orderWithPlaced(others, addedHere, folderId).forEach((modId, sortOrder) => {
            const e = byId.get(modId)!;
            if (e.sortOrder === sortOrder) return;
            rows.push({
                profileId: before.profileId, modId, parentFolderId: folderId, sortOrder,
                isEnabled: e.isEnabled ?? true, usedVersion: e.usedVersion ?? "",
            });
        });
    }
    if (rows.length > 0) await profiles.addModsToProfile(rows);
}
