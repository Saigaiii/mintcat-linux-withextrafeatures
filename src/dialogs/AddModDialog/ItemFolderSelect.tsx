import React from "react";
import {Button, Divider, Select} from "antd";
import {FolderAddOutlined} from "@ant-design/icons";
import {t} from "i18next";
import type {ItemFolders} from "@/dialogs/AddModDialog/ItemFolders";
import {type ListedMod, positionIn} from "@/dialogs/AddModDialog/AddPosition";

/**
 * Folder and place choice next to one mod in the Add Mod dialog. Each is shown plain while the
 * mod follows the default (the dialog's folder, the folder's end), outlined once it has its own.
 * The folder choice is hidden when there's only one folder.
 */
export function ItemFolderSelect({folders, itemKey, width = 130}: {
    folders?: ItemFolders;
    itemKey: string;
    width?: number;
}) {
    if (!folders) return null;
    const own = folders.overrides[itemKey];
    // a folder deleted meanwhile no longer counts (the mod goes to the dialog's folder)
    const hasOwn = own != null && own !== folders.defaultId && folders.options.some(o => o.value === own);
    const value = hasOwn ? own : folders.defaultId;
    const label = folders.options.find(o => o.value === value)?.label;
    const folderSelect = folders.options.length < 2 ? null : (
        <span title={label ? `${t("addMod.itemFolderTip")}: ${label}` : t("addMod.itemFolderTip")}
              aria-label={t("addMod.itemFolderTip")}
              style={{display: "inline-flex"}}>
            <Select size="small"
                    className={hasOwn ? "add-mod-item-folder own" : "add-mod-item-folder"}
                    variant={hasOwn ? "outlined" : "borderless"}
                    value={value}
                    options={folders.options}
                    popupMatchSelectWidth={false}
                    showSearch
                    optionFilterProp="label"
                    // a subfolder shows its own name here ("Custom Icons"), its path on hover
                    labelRender={({label: path}) => {
                        const text = String(path ?? "");
                        return <span title={text}>{text.split(" / ").pop()}</span>;
                    }}
                    style={{width}}
                    popupRender={folders.newFolder ? (menu) => (
                        <>
                            {menu}
                            <Divider style={{margin: "4px 0"}}/>
                            <Button type="text" size="small" block icon={<FolderAddOutlined/>}
                                    style={{justifyContent: "flex-start"}}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() => folders.newFolder?.(itemKey)}>
                                {t("newFolder.menuEntry")}
                            </Button>
                        </>
                    ) : undefined}
                    onChange={(id: number) => folders.set(itemKey, id)}/>
        </span>
    );
    return (
        <span onClick={(e) => e.stopPropagation()}
              style={{flexShrink: 0, display: "inline-flex", gap: 4}}>
            {folderSelect}
            {folders.positions &&
                <ItemPositionSelect folderId={value} itemKey={itemKey} positions={folders.positions}/>}
        </span>
    );
}

type PositionOption = { label: string; value: string } | { label: string; options: { label: string; value: string }[] };

/** Options per folder, made once per read of the list's mods (the same for every row) */
const optionsCache = new WeakMap<Map<number, ListedMod[]>, Map<number, PositionOption[]>>();
const noMods = new Map<number, ListedMod[]>();

/** At the end / at the top / above one of the folder's mods (with its install position) */
function positionOptions(byFolder: Map<number, ListedMod[]> | undefined, folderId: number): PositionOption[] {
    const all = byFolder ?? noMods;
    let perFolder = optionsCache.get(all);
    if (!perFolder) optionsCache.set(all, perFolder = new Map());
    let options = perFolder.get(folderId);
    if (!options) {
        const mods = all.get(folderId) ?? [];
        options = [
            {label: t("addMod.positionEnd"), value: "end"},
            {label: t("addMod.positionStart"), value: "start"},
            ...(mods.length > 0 ? [{
                label: t("addMod.positionAbove"),
                options: mods.map(m => ({label: `#${m.position}  ${m.name}`, value: `above:${m.modId}`})),
            }] : []),
        ];
        perFolder.set(folderId, options);
    }
    return options;
}

/** Where in its folder one mod goes: at the end (default), at the top, or above a chosen mod */
function ItemPositionSelect({folderId, itemKey, positions}: {
    folderId: number;
    itemKey: string;
    positions: NonNullable<ItemFolders["positions"]>;
}) {
    const byFolder = positions.modsByFolder;
    const value = positionIn(positions.choices[itemKey], folderId, byFolder);
    const mods = byFolder?.get(folderId);
    // nothing to choose in a folder without mods (a new one, say): top and end are the same
    const empty = byFolder != null && (mods?.length ?? 0) === 0;
    const above = value.startsWith("above:") ? mods?.find(m => `above:${m.modId}` === value) : undefined;
    const short = above ? t("addMod.positionAboveShort", {position: above.position})
        : t(value === "start" ? "addMod.positionStartShort" : "addMod.positionEndShort");
    const full = above ? `${short} ${above.name}`
        : t(value === "start" ? "addMod.positionStart" : "addMod.positionEnd");
    return (
        <span title={`${t("addMod.position")}: ${full}\n${t("addMod.positionHint")}`}
              aria-label={t("addMod.position")}
              style={{display: "inline-flex"}}>
            <Select size="small"
                    className={value === "end" ? "add-mod-item-position" : "add-mod-item-position own"}
                    variant={value === "end" ? "borderless" : "outlined"}
                    value={value}
                    disabled={empty}
                    options={positionOptions(byFolder, folderId)}
                    popupMatchSelectWidth={false}
                    styles={{popup: {root: {maxWidth: 380}}}}
                    showSearch
                    optionFilterProp="label"
                    labelRender={() => <span>{short}</span>}
                    style={{width: 128}}
                    data-testid="item-position"
                    onChange={(v: string) => positions.set(itemKey, v)}/>
        </span>
    );
}
