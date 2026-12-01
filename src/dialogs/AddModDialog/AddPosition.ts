/**
 * Where an added mod goes inside its folder: at its end (as before), at its top, or right above
 * a chosen mod. Each mod in the Add Mod window has its own choice, next to its folder. Higher in
 * the list wins when mods change the same files, so this decides which mod wins. Kept free of
 * storage and UI so it can be tested on its own.
 */

export type AddPosition =
    | { at: "end" }
    | { at: "start" }
    /** Above this mod (only in that folder; a mod that ends up in another folder goes to its end) */
    | { at: "above"; modId: number; folderId: number };

/** Each mod's choice in the window, by item key ("end", "start" or "above:<mod id>"); none: end */
export type PositionChoices = Record<string, string>;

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

/** A choice still possible in `folderId`: "above" a mod that isn't (or no longer) there is "end" */
export function positionIn(value: string | undefined, folderId: number, mods: Map<number, ListedMod[]> | undefined): string {
    if (value === "start") return value;
    const m = /^above:(\d+)$/.exec(value ?? "");
    if (!m) return "end";
    return (mods?.get(folderId) ?? []).some(x => x.modId === Number(m[1])) ? value! : "end";
}

/**
 * The positions of the given items (file paths, links, mod.io ids) that aren't "end", by item,
 * each checked against the folder the item goes to
 */
export function ownPositions<T extends string | number>(items: T[], keyOf: (item: T) => string, choices: PositionChoices,
                                                        folderOf: (key: string) => number,
                                                        mods: Map<number, ListedMod[]> | undefined): Record<string, AddPosition> {
    const result: Record<string, AddPosition> = {};
    for (const item of items) {
        const key = keyOf(item);
        if (choices[key] == null) continue;
        const folderId = folderOf(key);
        const value = positionIn(choices[key], folderId, mods);
        if (value !== "end") result[String(item)] = parsePosition(value, folderId);
    }
    return result;
}

/**
 * A folder's mods (ids, top to bottom) once the `added` ones are put where each asked to go among
 * the `others` (the mods already there, in their order). Added mods going to the same spot keep
 * their order in `added`; "above" a mod that isn't in this folder means the end.
 */
export function orderWithPlaced(others: number[], added: { modId: number; position: AddPosition }[], folderId: number): number[] {
    const addedIds = new Set(added.map(a => a.modId));
    const rest = others.filter(id => !addedIds.has(id));
    const indexOf = new Map(rest.map((id, i) => [id, i]));
    // the added mods going right above rest[i] (i = rest.length: at the end)
    const at: number[][] = Array.from({length: rest.length + 1}, () => []);
    for (const {modId, position} of added) {
        let i = rest.length;
        if (position.at === "start") i = 0;
        else if (position.at === "above" && position.folderId === folderId) i = indexOf.get(position.modId) ?? rest.length;
        at[i].push(modId);
    }
    const order: number[] = [];
    rest.forEach((id, i) => order.push(...at[i], id));
    order.push(...at[rest.length]);
    return order;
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
