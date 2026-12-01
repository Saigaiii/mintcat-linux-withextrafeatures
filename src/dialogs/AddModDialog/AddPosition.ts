/**
 * Where added mods go inside their folder: at its end (as before), at its start, or right above
 * a chosen mod. Higher in the list wins when mods change the same files, so this decides which
 * mod wins. Kept free of storage and UI so it can be tested on its own.
 */

export type AddPosition =
    | { at: "end" }
    | { at: "start" }
    /** Above this mod (only in its folder; mods going to other folders go to their end) */
    | { at: "above"; modId: number; folderId: number };

/** The Add Mod window remembers "start"/"end" (not a chosen mod) */
export const ADD_POSITION_KEY = "add-mod-dialog-position";

/** The position chooser's value: "end", "start" or "above:<mod id>" */
export function positionValue(position: AddPosition): string {
    return position.at === "above" ? `above:${position.modId}` : position.at;
}

/** A chooser value back to a position (`folderId`: the folder the chosen mod is in) */
export function parsePosition(value: string | null | undefined, folderId: number): AddPosition {
    if (value === "start") return {at: "start"};
    const m = /^above:(\d+)$/.exec(value ?? "");
    if (m) return {at: "above", modId: Number(m[1]), folderId};
    return {at: "end"};
}

/**
 * A folder's mods (ids, top to bottom) once `added` are put at `position` among the `others`
 * (the mods already there, in their order). `added` keep their own order.
 */
export function orderWithAdded(others: number[], added: number[], position: AddPosition, folderId: number): number[] {
    const rest = others.filter(id => !added.includes(id));
    let at = rest.length;
    if (position.at === "start") {
        at = 0;
    } else if (position.at === "above" && position.folderId === folderId) {
        const i = rest.indexOf(position.modId);
        if (i >= 0) at = i;
    }
    return [...rest.slice(0, at), ...added, ...rest.slice(at)];
}

/** A mod as the position chooser lists it */
export interface ListedMod {
    modId: number;
    name: string;
    /** Install position in the whole list (1 = top, wins conflicts), as the list shows it */
    position: number;
}

/**
 * Every folder's mods in list order, with their install positions: folders in list order (each
 * followed by its subfolders), a folder's mods by their place in it, mods outside any folder last
 * (as the mod list shows and installs them).
 */
export function modsByFolder(
    foldersInOrder: { id: number }[],
    entries: { modId: number; parentFolderId?: number | null; sortOrder?: number | null }[],
    nameOf: (modId: number) => string,
): Map<number, ListedMod[]> {
    const known = new Set(foldersInOrder.map(f => f.id));
    const inFolder = new Map<number, typeof entries>();
    const outside: typeof entries = [];
    for (const e of entries) {
        if (e.parentFolderId != null && known.has(e.parentFolderId)) {
            const list = inFolder.get(e.parentFolderId) ?? [];
            list.push(e);
            inFolder.set(e.parentFolderId, list);
        } else {
            outside.push(e);
        }
    }
    const result = new Map<number, ListedMod[]>();
    let position = 0;
    const seen = new Set<number>();
    const take = (list: typeof entries) => {
        const listed: ListedMod[] = [];
        for (const e of [...list].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))) {
            if (seen.has(e.modId)) continue;
            seen.add(e.modId);
            listed.push({modId: e.modId, name: nameOf(e.modId), position: ++position});
        }
        return listed;
    };
    for (const folder of foldersInOrder) result.set(folder.id, take(inFolder.get(folder.id) ?? []));
    take(outside);
    return result;
}
