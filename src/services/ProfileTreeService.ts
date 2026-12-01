import { ProfileTreeItem } from '@/models/profile/ProfileTreeItem';
import { ProfileTreeType, ProfileTreeGroupType } from '@/models/profile/types';
import type { ProfileData, ProfileModData } from '@/storage/dao/ProfileDAO';
import { StorageAPI } from '@/storage';
import type { CompleteModData } from '@/storage/dao/ModDAO';
import { planTreeSave, type SavedFolder } from '@/services/TreeSavePlan';

/**
 * ProfileTreeService
 * 负责 ProfileTree 的业务逻辑和数据转换
 * 作为 DAO 层和 ViewModel 层的桥梁
 */
export class ProfileTreeService {

    // ====================================
    // 数据转换：DAO DTO ↔ Domain Model
    // ====================================

    /**
     * 从数据库加载并构建 Profile Tree Root
     * Migrated from ProfileViewModel.buildProfileTreeFromDatabase
     * Renamed from loadProfileTree to loadProfileTreeRoot
     */
    public async loadProfileTreeRoot(profileData: ProfileData): Promise<ProfileTreeItem> {
        const profiles = await StorageAPI.getProfiles();
        const root = new ProfileTreeItem(ProfileTreeGroupType.ROOT, ProfileTreeType.FOLDER, "root");

        try {
            const treeData = await profiles.getProfileTree(profileData.id!);

            if (treeData) {
                root.children = [];

                const allMods: any[] = [...treeData.mods];
                for (const folder of treeData.folders) {
                    if (folder.mods && folder.mods.length > 0) {
                        allMods.push(...folder.mods);
                    }
                }

                const modsApi = await StorageAPI.getMods();
                const allModData = await modsApi.getAllMods();

                for (const folder of treeData.folders) {
                    await this.addFolderToTree(root, folder, allMods, allModData);
                }

                // treeData.mods already includes both true root mods and orphaned mods
                // (parentFolderId references a deleted folder), no further filtering needed
                for (const modData of treeData.mods) {
                    const modItem = allModData.find(m => m.modId === modData.modId);
                    if (modItem) {
                        const isEnabled = modData.isEnabled ?? true;
                        const usedVersion = modData.usedVersion ?? "";
                        root.add(modItem.modId, ProfileTreeType.ITEM, "", isEnabled, usedVersion);
                    }
                }
            }

        } catch (error) {
            console.error(`[ProfileTreeService] Failed to build profile tree for ${profileData.name}:`, error);
        }

        return root;
    }

    /**
     * 保存 ProfileTree 到数据库
     * Migrated from ProfileViewModel.saveProfileTreeToDatabase
     */
    public async saveProfileTree(root: ProfileTreeItem, profileId: number): Promise<void> {
        const profileDAO = await StorageAPI.getProfiles();

        // The tree is written over what is saved, and every folder keeps its id: other parts of
        // MINTCAT (an open Add Mod window, the remembered folder) refer to folders by id, and
        // clearing and re-making them (as before) gave all of them new ids on every drag.
        // Folders new in the tree are made, folders gone from it deleted once they're empty.
        // Nothing is cleared first, so a failure part way leaves the list as it was, or partly
        // reordered, never emptied.
        const saved = new Map<number, SavedFolder>();
        for (const f of await profileDAO.getProfileFolders(profileId)) {
            if (f.id != null) saved.set(f.id, {name: f.name, parentFolderId: f.parentFolderId ?? null, sortOrder: f.sortOrder ?? 0});
        }
        const existing = new Set(saved.keys());
        const plan = planTreeSave(root.children, saved);
        const ids = new Map<number, number>();
        for (const id of existing) ids.set(id, id);
        // Names taken in each place right now (folders inside one folder need different names;
        // the top level doesn't care). A folder that would take a name still in use somewhere
        // that's about to change goes through a temporary name, renamed at the end.
        const taken = new Map<string, number>();
        const placeKey = (parentId: number | null, name: string) => `${parentId}\u0000${name}`;
        for (const [id, f] of saved) {
            if (f.parentFolderId != null) taken.set(placeKey(f.parentFolderId, f.name), id);
        }
        const nameFor = (id: number | null, parentId: number | null, name: string): string | null => {
            if (parentId == null) return name;
            const holder = taken.get(placeKey(parentId, name));
            return holder == null || holder === id ? name : null;
        };
        const made: number[] = [];
        /** final names to give once every folder is where it belongs */
        const names: { id: number; name: string }[] = [];
        try {
            // 1. new folders, parents first
            for (const folder of plan.folders) {
                if (folder.existing) continue;
                const parentFolderId = folder.parentKey != null ? ids.get(folder.parentKey) ?? null : null;
                const free = nameFor(null, parentFolderId, folder.name);
                const created = await profileDAO.createFolder({
                    profileId,
                    name: free ?? `\u0001new${folder.key}`,
                    parentFolderId,
                    folderType: 'custom',
                    sortOrder: folder.sortOrder,
                });
                if (!created?.id) throw new Error(`folder "${folder.name}" was not saved`);
                ids.set(folder.key, created.id);
                made.push(created.id);
                if (free == null) names.push({id: created.id, name: folder.name});
                else if (parentFolderId != null) taken.set(placeKey(parentFolderId, folder.name), created.id);
            }
        } catch (error) {
            // nothing points at these yet
            await profileDAO.deleteFoldersOnly(made).catch(() => undefined);
            console.error('[ProfileTreeService] Failed to save profile tree:', error);
            throw error;
        }
        try {
            // 2. folders already saved that moved, were renamed or changed position
            for (const folder of plan.folders) {
                if (!folder.existing || !folder.changed) continue;
                const parentFolderId = folder.parentKey != null ? ids.get(folder.parentKey) ?? null : null;
                const before = saved.get(folder.key)!;
                let name = folder.name;
                if (folder.changedPlaceOrName) {
                    if (before.parentFolderId != null) taken.delete(placeKey(before.parentFolderId, before.name));
                    const free = nameFor(folder.key, parentFolderId, folder.name);
                    if (free == null) {
                        name = `\u0001moved${folder.key}`;
                        names.push({id: folder.key, name: folder.name});
                    } else if (parentFolderId != null) {
                        taken.set(placeKey(parentFolderId, folder.name), folder.key);
                    }
                }
                await profileDAO.placeFolder(folder.key, {parentFolderId, sortOrder: folder.sortOrder, name});
            }
            // 3. mods: only those whose folder, position or state changed, all together; mods no
            //    longer in the tree out
            const current = new Map((await profileDAO.getProfileMods(profileId)).map(m => [m.modId, m]));
            const wanted = new Map<number, Omit<ProfileModData, 'id' | 'createdAt' | 'updatedAt'>>();
            for (const mod of plan.mods) {
                // the same mod twice: the later one wins
                wanted.set(mod.modId, {
                    profileId,
                    modId: mod.modId,
                    parentFolderId: mod.folderKey != null ? ids.get(mod.folderKey) : undefined,
                    sortOrder: mod.sortOrder,
                    isEnabled: mod.enabled,
                    usedVersion: mod.usedVersion,
                });
            }
            const rows = [...wanted.values()].filter(row => {
                const now = current.get(row.modId);
                return !now || (now.parentFolderId ?? null) !== (row.parentFolderId ?? null)
                    || (now.sortOrder ?? 0) !== (row.sortOrder ?? 0) || (now.isEnabled ?? true) !== (row.isEnabled ?? true)
                    || (now.usedVersion ?? "") !== (row.usedVersion ?? "");
            });
            await profileDAO.addModsToProfile(rows);
            const gone = [...current.keys()].filter(id => !wanted.has(id));
            if (gone.length > 0 && !(await profileDAO.removeModsFromProfile(profileId, gone))) {
                throw new Error("mods taken out of the list were not removed");
            }
            // 4. folders gone from the tree (now empty)
            await profileDAO.deleteFoldersOnly([...existing].filter(id => !plan.keptExisting.has(id)));
        } catch (error) {
            console.error('[ProfileTreeService] Failed to save profile tree:', error);
            throw error;
        } finally {
            // 5. real names for folders that went through a temporary one (also after a
            //    failure: no folder may keep a temporary name)
            for (const {id, name} of names) {
                await this.nameFolder(profileDAO, id, name);
            }
        }
    }

    /**
     * Give a folder its name; when another folder in the same place has it already (two folders
     * of one name in the tree), "name (2)", "name (3)", …
     */
    private async nameFolder(profileDAO: any, id: number, name: string): Promise<void> {
        for (let n = 1; n < 50; n++) {
            try {
                await profileDAO.updateFolderName(id, n === 1 ? name : `${name} (${n})`);
                return;
            } catch {
                // taken: the next number
            }
        }
        console.error(`[ProfileTreeService] could not name folder ${id} "${name}"`);
    }

    // ====================================
    // 树结构操作
    // ====================================

    /**
     * 添加 mod 到树
     * Migrated from ProfileTree.addMod
     */
    public addModToTree(root: ProfileTreeItem, modId: number, parentId: number = 0): void {
        const parent = this.findNode(root.children, parentId);
        if (parent) {
            parent.add(modId, ProfileTreeType.ITEM);
        } else {
            root.add(modId, ProfileTreeType.ITEM);
        }
    }

    /**
     * 移除 mod
     * Migrated from ProfileTree.removeMod
     */
    public removeModFromTree(root: ProfileTreeItem, modId: number): void {
        root.remove(modId);
    }

    /**
     * 设置文件夹名称
     * Migrated from ProfileTree.setGroupName
     */
    public setGroupName(root: ProfileTreeItem, id: number, name: string): void {
        const parent = this.findNode(root.children, id);
        if (parent) {
            parent.name = name;
        }
    }

    /**
     * 获取文件夹名称
     * Migrated from ProfileTree.getGroupName
     */
    public getGroupName(root: ProfileTreeItem, id: number): string | undefined {
        const node = this.findNode(root.children, id);
        return node?.name;
    }

    /**
     * 添加新文件夹
     * Migrated from ProfileTree.addGroup
     */
    public addGroup(root: ProfileTreeItem, name: string, parentId: number = 0): void {
        const parent = this.findNode(root.children, parentId);
        const newId = this.generateId();

        if (parent) {
            parent.children.push(new ProfileTreeItem(newId, ProfileTreeType.FOLDER, name));
        } else {
            // 默认添加到根目录
            root.add(newId, ProfileTreeType.FOLDER, name);
        }
    }

    /**
     * 移除文件夹
     * Migrated from ProfileTree.removeGroup
     */
    public removeGroup(root: ProfileTreeItem, id: number): ProfileTreeItem | undefined {
        const { parent, node } = this.findNodeWithParent(root.children, id, root);

        if (parent && node) {
            parent.children = parent.children.filter(child => child.id !== id);
            return node;
        }
        return undefined;
    }

    /**
     * 排序节点
     * Migrated from TreeViewModel.sortMods
     */
    public async sortTreeNodes(root: ProfileTreeItem, order: string): Promise<void> {
        // 获取树中所有 mod 的完整数据（包含 status）用于排序
        const allMods = await this.getModsForTree(root);

        // 递归排序所有文件夹（包括自定义文件夹和嵌套子文件夹）
        await this.sortNodeRecursive(root, order, allMods);
    }

    /**
     * 获取当前配置树中所有 mods 的列表
     * Migrated from ProfileTree.getModList
     */
    /**
     * 获取 Profile Tree 中所有模组的完整数据
     * @param root Profile 树根节点
     * @returns 完整模组数据列表
     */
    public async getModsForTree(root: ProfileTreeItem): Promise<CompleteModData[]> {
        const modIds: number[] = [];

        const traverse = (node: ProfileTreeItem) => {
            if (node.type === ProfileTreeType.ITEM) {
                modIds.push(node.id);
            } else {
                for (const child of node.children) {
                    traverse(child);
                }
            }
        };

        traverse(root);

        const modsDAO = await StorageAPI.getMods();
        return await modsDAO.getBatchCompleteModDataOptimized(modIds);
    }

    // ====================================
    // 业务规则
    // ====================================


    // ====================================
    // 私有辅助方法
    // ====================================

    /**
     * 生成随机 ID（基于 UUID）
     * Migrated from ProfileTree.makeId
     */
    private generateId(): number {
        const uuid = crypto.randomUUID();
        const hex = uuid.replace(/-/g, '');
        // 只取字符数字部分，避免字母导致的转换问题
        const numericPart = hex.replace(/[a-f]/g, '');
        const bigNum = BigInt('0x' + numericPart.substring(0, 16));
        return Number(bigNum % BigInt(2147483647)); // 使用 32 位整数范围
    }

    /**
     * 查找指定 ID 的节点
     * Migrated from ProfileTree.findNode
     */
    private findNode(items: ProfileTreeItem[], targetId: number): ProfileTreeItem | undefined {
        if (targetId === 0) {
            return undefined;
        }
        for (const item of items) {
            if (item.id === targetId) {
                return item;
            }
            const found = this.findNode(item.children, targetId);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    /**
     * 查找指定 ID 的节点及其父节点
     * Migrated from ProfileTree.findNodeWithParent
     */
    private findNodeWithParent(items: ProfileTreeItem[], targetId: number, parent?: ProfileTreeItem): { parent?: ProfileTreeItem, node?: ProfileTreeItem } {
        if (targetId === 0) {
            return { parent, node: undefined };
        }

        for (const item of items) {
            if (item.id === targetId) {
                return { parent, node: item };
            }
            const found = this.findNodeWithParent(item.children, targetId, item);
            if (found.node) {
                return found;
            }
        }
        return { parent: undefined, node: undefined };
    }

    /**
     * 递归排序节点及其所有子文件夹
     * Supports new format: name_asc, name_desc, time_asc, time_desc, verified_asc, verified_desc
     * Also supports legacy format: asc, desc, time
     */
    private static approvalStatusOrder(status: string | undefined): number {
        const order: Record<string, number> = { Verified: 0, Approved: 1, Sandbox: 2 };
        return order[status ?? ''] ?? 2;
    }

    private async sortNodeRecursive(node: ProfileTreeItem, order: string, allMods: CompleteModData[]): Promise<void> {
        // 如果是文件夹，排序其子项
        if (node.type === ProfileTreeType.FOLDER && node.children.length > 0) {
            node.children.sort((a, b) => {
                if (a.type === ProfileTreeType.ITEM && b.type === ProfileTreeType.ITEM) {
                    const modAData = allMods.find(m => m.modId === a.id);
                    const modBData = allMods.find(m => m.modId === b.id);

                    // If mods not found, keep original order
                    if (!modAData || !modBData) return 0;

                    // Parse sort field and direction
                    // New format: name_asc, name_desc, time_asc, time_desc, verified_asc, verified_desc
                    // Legacy format: asc, desc, time
                    let field: string;
                    let direction: string;

                    if (order.includes('_')) {
                        [field, direction] = order.split('_');
                    } else {
                        // Legacy format compatibility
                        field = order === 'time' ? 'time' : 'name';
                        direction = order === 'asc' ? 'asc' : 'desc';
                    }

                    if (field === 'name') {
                        const result = modAData.displayName.localeCompare(modBData.displayName);
                        return direction === 'asc' ? result : -result;
                    } else if (field === 'time') {
                        const timeA = modAData.status?.lastUpdateDate || 0;
                        const timeB = modBData.status?.lastUpdateDate || 0;
                        const cmp = direction === 'asc' ? timeA - timeB : timeB - timeA;
                        // 稳定排序：时间相同时（如 lastUpdateDate 均为 0）按 modId 排序，避免新加 mod 或未下载 mod 之间顺序乱序
                        if (cmp !== 0) return cmp;
                        return (modAData.modId ?? 0) - (modBData.modId ?? 0);
                    } else if (field === 'verified') {
                        const priorityA = ProfileTreeService.approvalStatusOrder(modAData.approvalStatus);
                        const priorityB = ProfileTreeService.approvalStatusOrder(modBData.approvalStatus);
                        const cmp = direction === 'asc' ? priorityA - priorityB : priorityB - priorityA;
                        if (cmp !== 0) return cmp;
                        return (modAData.modId ?? 0) - (modBData.modId ?? 0);
                    }
                } else if (a.type === ProfileTreeType.ITEM && b.type === ProfileTreeType.FOLDER) {
                    return -1;
                } else if (a.type === ProfileTreeType.FOLDER && b.type === ProfileTreeType.ITEM) {
                    return 1;
                }
                return 0;
            });

            // 递归处理子文件夹
            for (const child of node.children) {
                if (child.type === ProfileTreeType.FOLDER) {
                    await this.sortNodeRecursive(child, order, allMods);
                }
            }
        }
    }
    /**
     * 添加文件夹和其 mods 到 profile tree
     * Migrated from ProfileViewModel.addFolderToTree
     */
    private async addFolderToTree(
        root: ProfileTreeItem,
        folderData: any,
        allMods: any[],
        allModData: any[],
        parentNode?: ProfileTreeItem
    ): Promise<void> {
        let folderNode = this.findFolderNode(root, folderData.id);
        if (!folderNode) {
            folderNode = new ProfileTreeItem(folderData.id, ProfileTreeType.FOLDER, folderData.name);

            if (parentNode) {
                parentNode.children.push(folderNode);
            } else {
                root.children.push(folderNode);
            }
        }

        const folderMods = folderData.mods || allMods.filter(mod => mod.parentFolderId === folderData.id);

        for (const modData of folderMods) {
            const modItem = allModData.find(m => m.modId === modData.modId);
            if (modItem) {
                const isEnabled = modData.isEnabled ?? true;
                const usedVersion = modData.usedVersion ?? "";
                folderNode.add(modItem.modId, ProfileTreeType.ITEM, "", isEnabled, usedVersion);
            } else {
                console.warn(`[ProfileTreeService] Mod not found for mod_id ${modData.modId} in folder ${folderData.name}`);
            }
        }

        if (folderData.children && folderData.children.length > 0) {
            for (const childFolder of folderData.children) {
                await this.addFolderToTree(root, childFolder, allMods, allModData, folderNode);
            }
        }
    }

    /**
     * 查找文件夹节点
     * Migrated from ProfileViewModel.findFolderNode
     */
    private findFolderNode(root: ProfileTreeItem, folderId: number): ProfileTreeItem | null {
        if (root.type === ProfileTreeType.FOLDER && root.id === folderId) {
            return root;
        }

        for (const child of root.children) {
            const found = this.findFolderNode(child, folderId);
            if (found) {
                return found;
            }
        }

        return null;
    }


    /**
     * Duplicate profile tree (folders and mods) to a new profile
     */
    public async duplicateProfileTree(sourceProfileId: number, targetProfileId: number): Promise<void> {
        console.log(`[ProfileTreeService] duplicateProfileTree called, sourceProfileId=${sourceProfileId}, targetProfileId=${targetProfileId}`);

        const profileDAO = await StorageAPI.getProfiles();

        const sourceFolders = await profileDAO.getProfileFolders(sourceProfileId);
        const sourceMods = await profileDAO.getProfileMods(sourceProfileId);

        const folderIdMap = new Map<number, number>();

        for (const folder of sourceFolders) {
            const newFolder = await profileDAO.createFolder({
                profileId: targetProfileId,
                parentFolderId: folder.parentFolderId ? undefined : null,
                name: folder.name,
                folderType: folder.folderType || 'custom',
                sortOrder: folder.sortOrder || 0,
                isExpanded: folder.isExpanded ?? true
            });

            if (newFolder?.id) {
                folderIdMap.set(folder.id!, newFolder.id);
            }
        }

        for (const folder of sourceFolders) {
            if (folder.parentFolderId) {
                const newParentId = folderIdMap.get(folder.id!);
                const originalParentId = folder.parentFolderId;

                if (newParentId) {
                    const originalNewParent = sourceFolders.find(f => f.id === originalParentId);
                    if (originalNewParent) {
                        const newActualParentId = folderIdMap.get(originalNewParent.id!);
                        if (newActualParentId) {
                            await profileDAO.updateFolder(newParentId, { parentFolderId: newActualParentId });
                        }
                    }
                }
            }
        }

        for (const mod of sourceMods) {
            await profileDAO.addModToProfile({
                profileId: targetProfileId,
                modId: mod.modId,
                parentFolderId: mod.parentFolderId ? folderIdMap.get(mod.parentFolderId) : null,
                sortOrder: mod.sortOrder || 0,
                isEnabled: mod.isEnabled ?? true,
                usedVersion: mod.usedVersion || ""
            });
        }

        console.log(`[ProfileTreeService] duplicateProfileTree completed successfully`);
    }
}
