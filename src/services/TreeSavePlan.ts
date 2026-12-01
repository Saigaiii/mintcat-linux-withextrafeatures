/**
 * What saving the mod list's tree has to do, worked out before touching the database: which
 * folders are new and which are already saved (by id), where every folder and mod goes, and
 * which saved folders are gone. Kept free of storage so it can be tested on its own.
 */
import {ProfileTreeType} from "@/models/profile/types";

/** The parts of a tree node the plan reads */
export interface TreeNode {
    id: number;
    type: ProfileTreeType;
    name: string;
    children: TreeNode[];
    enabled: boolean;
    usedVersion: string;
}

export interface SavedFolder {
    name: string;
    parentFolderId?: number | null;
    sortOrder?: number | null;
}

export interface PlannedFolder {
    /** A saved folder's id, or (negative) a key standing for a new folder */
    key: number;
    /** Already saved (keeps its id) */
    existing: boolean;
    name: string;
    /** Parent's key (null: top level) */
    parentKey: number | null;
    sortOrder: number;
    /** Saved, but now in another parent or under another name */
    changedPlaceOrName: boolean;
    /** Saved, and something about it changed (place, name or position) */
    changed: boolean;
}

export interface PlannedMod {
    modId: number;
    folderKey: number | null;
    sortOrder: number;
    enabled: boolean;
    usedVersion: string;
}

export interface TreeSavePlan {
    /** Parents before their subfolders */
    folders: PlannedFolder[];
    mods: PlannedMod[];
    /** Saved folders still in the tree (the other saved ones are deleted) */
    keptExisting: Set<number>;
}

/**
 * The plan for a tree's top-level nodes. Positions count folders and mods together, as the list
 * shows them (and as the list was always saved).
 */
export function planTreeSave(children: TreeNode[], saved: Map<number, SavedFolder>): TreeSavePlan {
    const plan: TreeSavePlan = {folders: [], mods: [], keptExisting: new Set()};
    let nextNew = -1;
    const walk = (nodes: TreeNode[], parentKey: number | null) => {
        nodes.forEach((node, index) => {
            if (node.type === ProfileTreeType.FOLDER) {
                // A saved folder keeps its id (once: a second folder with that id is new). New
                // folders get their own keys, whatever id the tree gave them (several can share one).
                const before = plan.keptExisting.has(node.id) ? undefined : saved.get(node.id);
                const existing = before != null;
                const key = existing ? node.id : nextNew--;
                if (existing) plan.keptExisting.add(node.id);
                plan.folders.push({
                    key,
                    existing,
                    name: node.name,
                    parentKey,
                    sortOrder: index,
                    changedPlaceOrName: existing
                        && ((before.parentFolderId ?? null) !== parentKey || before.name !== node.name),
                    changed: !existing || (before.parentFolderId ?? null) !== parentKey || before.name !== node.name
                        || (before.sortOrder ?? 0) !== index,
                });
                walk(node.children, key);
            } else if (node.type === ProfileTreeType.ITEM) {
                plan.mods.push({
                    modId: node.id,
                    folderKey: parentKey,
                    sortOrder: index,
                    enabled: node.enabled,
                    usedVersion: node.usedVersion,
                });
            }
        });
    };
    walk(children, null);
    return plan;
}
