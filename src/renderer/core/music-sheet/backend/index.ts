/**
 * 这里不应该写任何和UI有关的逻辑，只是简单的数据库操作
 *
 * 除了frontend文件夹外，其他任何地方不应该直接调用此处定义的函数
 */

import { localPluginName, musicRefSymbol, sortIndexSymbol, timeStampSymbol } from "@/common/constant";
import { nanoid } from "nanoid";
import musicSheetDB from "../../db/music-sheet-db";
import { produce } from "immer";
import defaultSheet from "../common/default-sheet";
import { getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import { getUserPreferenceIDB, setUserPreferenceIDB } from "@/renderer/utils/user-perference";

/******************** 内存缓存 ***********************/
// 默认歌单，快速判定是否在列表中
const favoriteMusicListIds = new Set<string>();
// 全部的歌单列表(无详情，只有ID)
let musicSheets: IMusic.IDBMusicSheetItem[] = [];
// 星标的歌单信息
let starredMusicSheets: IMedia.IMediaBase[] = [];

/******************** 方法 ***********************/

/**
 * 获取全部音乐信息
 * @returns
 */
export function getAllSheets() {
    return musicSheets.filter(s => !s._isDeleted);
}

export function getAllStarredSheets() {
    return starredMusicSheets;
}

/**
 * 查询所有歌单信息（无详情）
 *
 * @returns 全部歌单信息
 */
export async function queryAllSheets() {
    try {
        // 读取全部歌单
        const allSheets = await musicSheetDB.sheets.toArray();
        let needsMigration = false;

        // 兼容性与迁移：补全 _isDeleted 和 _updatedAt 和 _synced
        allSheets.forEach(sheet => {
            if (sheet._isDeleted === undefined || sheet._updatedAt === undefined || sheet._synced === undefined) {
                needsMigration = true;
                sheet._isDeleted = sheet._isDeleted ?? false;
                sheet._updatedAt = sheet._updatedAt ?? (sheet.createAt || 0);
                sheet._synced = true;
                if (sheet.musicList) {
                    sheet.musicList.forEach(m => {
                        m._isDeleted = m._isDeleted ?? false;
                        m._updatedAt = m._updatedAt ?? sheet._updatedAt;
                        m._synced = true;
                    });
                }
            }
        });

        if (needsMigration && allSheets.length > 0) {
            await musicSheetDB.sheets.bulkPut(allSheets);
        }

        const defaultSheetIndex = allSheets.findIndex(item => item.id === defaultSheet.id);

        if (allSheets.length === 0 || defaultSheetIndex === -1) {
            const initialDefaultSheet = { ...defaultSheet, _isDeleted: false, _updatedAt: Date.now(), _synced: false };
            await musicSheetDB.transaction(
                "readwrite",
                musicSheetDB.sheets,
                async () => {
                    musicSheetDB.sheets.put(initialDefaultSheet);
                },
            );
            musicSheets = [initialDefaultSheet, ...allSheets];
        } else {
            const dbDefaultSheet = allSheets.find(
                (item) => item.id === defaultSheet.id,
            );
            dbDefaultSheet.musicList.forEach((mi) => {
                favoriteMusicListIds.add(getMediaPrimaryKey(mi));
            });
            musicSheets = allSheets;

            if (defaultSheetIndex !== 0) {
                allSheets.splice(defaultSheetIndex, 1);
                allSheets.unshift(dbDefaultSheet);
            }
        }

        // 过滤掉已删除的歌单返回给前端
        return musicSheets.filter(s => !s._isDeleted);
    } catch (e) {
        console.log(e);
        return musicSheets.filter(s => !s._isDeleted);
    }
}

/**
 * 查询所有收藏歌单
 * @returns 收藏歌单信息
 */
export async function queryAllStarredSheets() {
    try {
        starredMusicSheets =
            (await getUserPreferenceIDB("starredMusicSheets")) || [];
        return starredMusicSheets;
    } catch {
        return [];
    }
}

/**
 * 新建歌单
 * @param sheetName 歌单名
 * @returns 新建的歌单信息
 */
export async function addSheet(sheetName: string) {
    // 严格按 ID 合并的模式下，直接生成新 ID，无需寻找同名墓碑复活
    const id = nanoid();
    const newSheet: IMusic.IMusicSheetItem = {
        id,
        title: sheetName,
        createAt: Date.now(),
        platform: localPluginName,
        musicList: [],
        $$sortIndex: musicSheets[musicSheets.length - 1].$$sortIndex + 1,
        _isDeleted: false,
        _updatedAt: Date.now(),
        _synced: false,
    };
    try {
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            async () => {
                musicSheetDB.sheets.put(newSheet);
            },
        );
        musicSheets = [...musicSheets, newSheet];
        return newSheet;
    } catch {
        throw new Error("新建失败");
    }
}

/**
 * 更新歌单信息
 * @param sheetId 歌单ID
 * @param newData 最新的歌单信息
 * @returns
 */
export async function updateSheet(
    sheetId: string,
    newData: Partial<IMusic.IMusicSheetItem>,
) {
    try {
        if (!newData) {
            return;
        }

        // 自动注入更新时间戳（如果外部没有明确传入 _updatedAt，例如恢复同步时会传入）
        const updatedData = {
            ...newData,
            _updatedAt: newData._updatedAt ?? Date.now(),
            _synced: false,
        };

        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            async () => {
                musicSheetDB.sheets.update(sheetId, updatedData);
            },
        );

        musicSheets = produce(musicSheets, (draft) => {
            const currentIndex = draft.findIndex((_) => _.id === sheetId);
            if (currentIndex === -1) {
                draft.push(updatedData as IMusic.IDBMusicSheetItem);
            } else {
                draft[currentIndex] = {
                    ...draft[currentIndex],
                    ...updatedData,
                };
            }
        });
    } catch (e) {
        // 更新歌单信息失败
        console.log(e);
    }
}

/**
 * 移除歌单
 * @param sheetId 歌单ID
 * @returns 删除后的ID
 */
export async function removeSheet(sheetId: string) {
    try {
        if (sheetId === defaultSheet.id) {
            // 默认歌单不可删除
            return;
        }
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                const targetSheet = musicSheets.find((item) => item.id === sheetId);

                await removeMusicFromSheet(
                    targetSheet.musicList ?? ([] as any),
                    sheetId,
                );

                const timeStamp = Date.now();
                await musicSheetDB.sheets.update(sheetId, {
                    _isDeleted: true,
                    _updatedAt: timeStamp,
                    _synced: false,
                });

                musicSheets = produce(musicSheets, (draft) => {
                    const idx = draft.findIndex((it) => it.id === sheetId);
                    if (idx !== -1) {
                        draft[idx]._isDeleted = true;
                        draft[idx]._updatedAt = timeStamp;
                        draft[idx]._synced = false;
                    }
                });
            },
        );
        return musicSheets.filter((it) => !it._isDeleted);
    } catch (e) {
        console.log(e);
    }
}

/**
 * 清空所有音乐
 * @param sheetId 歌单ID
 * @returns 删除后的ID
 */
export async function clearSheet(sheetId: string) {
    try {
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                const targetSheet = musicSheets.find((item) => item.id === sheetId);
                await removeMusicFromSheet(
                    targetSheet.musicList ?? ([] as any),
                    sheetId,
                );
                const timeStamp = Date.now();
                const newMusicList = (targetSheet.musicList ?? []).map(mi => ({ ...mi, _isDeleted: true, _updatedAt: timeStamp, _synced: false }));
                targetSheet.musicList = newMusicList;
                targetSheet._updatedAt = timeStamp;
                targetSheet._synced = false;
                await musicSheetDB.sheets.update(sheetId, {
                    musicList: newMusicList,
                    _updatedAt: timeStamp,
                    _synced: false,
                });
            },
        );
        return [...musicSheets].filter(s => !s._isDeleted);
    } catch (e) {
        console.log(e);
    }
}

/**
 * 收藏歌单
 * @param sheet
 */
export async function starMusicSheet(sheet: IMedia.IMediaBase) {
    const newSheets = [...starredMusicSheets, sheet];
    await setUserPreferenceIDB("starredMusicSheets", newSheets);
    starredMusicSheets = newSheets;
}

/**
 * 取消收藏歌单
 * @param sheet
 */
export async function unstarMusicSheet(sheet: IMedia.IMediaBase) {
    const newSheets = starredMusicSheets.filter(
        (item) => !isSameMedia(item, sheet),
    );
    await setUserPreferenceIDB("starredMusicSheets", newSheets);
    starredMusicSheets = newSheets;
}

/**
 * 收藏歌单排序
 */

export async function setStarredMusicSheets(sheets: IMedia.IMediaBase[]) {
    await setUserPreferenceIDB("starredMusicSheets", sheets);
    starredMusicSheets = sheets;
}

/**************************** 歌曲相关方法 ************************/

/**
 * 添加歌曲到歌单
 * @param musicItems
 * @param sheetId
 * @returns
 */
export async function addMusicToSheet(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    sheetId: string,
) {
    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    try {
        // 当前的列表
        const targetSheet = musicSheets.find((item) => item.id === sheetId);
        if (!targetSheet) {
            return;
        }
        // 筛选出不在列表中的项目
        const targetMusicList = targetSheet.musicList ?? [];
        const timeStamp = Date.now();

        // 处理已经在列表中的歌曲（可能是墓碑复活）
        let modifiedExisting = false;
        const newMusicList = targetMusicList.map(mi => {
            const idx = _musicItems.findIndex(item => isSameMedia(mi, item));
            if (idx !== -1 && mi._isDeleted) {
                modifiedExisting = true;
                return { ...mi, _isDeleted: false, _updatedAt: timeStamp, _synced: false };
            }
            return mi;
        });

        // 要添加到音乐列表中的全新项目
        const validMusicItems = _musicItems.filter(
            (item) => -1 === targetMusicList.findIndex((mi) => isSameMedia(mi, item)),
        );

        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.musicStore,
            musicSheetDB.sheets,
            async () => {
                // 寻找已入库的音乐项目
                const allMusic = await musicSheetDB.musicStore.bulkGet(
                    validMusicItems.map((item) => [item.platform, item.id]),
                );
                allMusic.forEach((mi, index) => {
                    if (mi) {
                        mi[musicRefSymbol] += 1;
                    } else {
                        allMusic[index] = {
                            ...validMusicItems[index],
                            [musicRefSymbol]: 1,
                        };
                    }
                });
                await musicSheetDB.musicStore.bulkPut(allMusic);
                await musicSheetDB.sheets
                    .where("id")
                    .equals(sheetId)
                    .modify((obj) => {
                        obj.artwork =
                            validMusicItems[validMusicItems.length - 1]?.artwork ??
                            obj.artwork;
                        obj.musicList = [
                            ...newMusicList,
                            ...validMusicItems.map((item, index) => ({
                                platform: item.platform,
                                id: item.id,
                                [sortIndexSymbol]: newMusicList.length + index,
                                [timeStampSymbol]: timeStamp,
                                _isDeleted: false,
                                _updatedAt: timeStamp,
                                _synced: false,
                            })),
                        ];
                        obj._updatedAt = timeStamp;
                        obj._synced = false;
                        targetSheet.artwork = obj.artwork;
                        targetSheet.musicList = obj.musicList;
                        targetSheet._updatedAt = timeStamp;
                        targetSheet._synced = false;
                        musicSheets = [...musicSheets];
                    });
            },
        );

        if (sheetId === defaultSheet.id) {
            _musicItems.forEach((mi) => {
                favoriteMusicListIds.add(getMediaPrimaryKey(mi));
            });
        }

        return musicSheets;
    } catch {
        console.log("error!!");
    }
}

/**
 * 从歌单内移除歌曲
 * @param musicItems 要移除的歌曲
 * @param sheetId 歌单ID
 * @returns
 */
export async function removeMusicFromSheet(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    sheetId: string,
) {
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return;
    }
    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    const timeStamp = Date.now();
    let changed = false;

    const newMusicList = (targetSheet.musicList ?? []).map(mi => {
        if (_musicItems.findIndex(item => isSameMedia(mi, item)) !== -1) {
            if (!mi._isDeleted) {
                changed = true;
                return { ...mi, _isDeleted: true, _updatedAt: timeStamp, _synced: false };
            }
        }
        return mi;
    });

    if (!changed) return;

    try {
        await musicSheetDB.transaction("rw", musicSheetDB.sheets, async () => {
            const activeSongs = newMusicList.filter(m => !m._isDeleted);
            const lastMusic = activeSongs[activeSongs.length - 1];
            let newArtwork: string | undefined;
            if (lastMusic) {
                const detail = await musicSheetDB.musicStore.get([lastMusic.platform, lastMusic.id]);
                newArtwork = detail?.artwork;
            }

            await musicSheetDB.sheets.update(sheetId, {
                artwork: newArtwork,
                musicList: newMusicList,
                _updatedAt: timeStamp,
                _synced: false,
            });
            targetSheet.artwork = newArtwork;
            targetSheet.musicList = newMusicList;
            targetSheet._updatedAt = timeStamp;
            targetSheet._synced = false;
            musicSheets = [...musicSheets];
        });

        if (sheetId === defaultSheet.id) {
            _musicItems.forEach((mi) => {
                favoriteMusicListIds.delete(getMediaPrimaryKey(mi));
            });
        }
    } catch (e) {
        console.log(e);
        throw e;
    }
}

/** 获取歌单内的歌曲详细信息 */
export async function getSheetItemDetail(
    sheetId: string,
): Promise<IMusic.IMusicSheetItem | null> {
    // 取太多歌曲时会卡顿， 1000首歌大约100ms
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return null;
    }
    const tmpResult = [];
    const fullMusicList = targetSheet.musicList ?? [];
    // 过滤掉已删除的歌曲，但保留需要查询的有效歌曲列表
    const musicList = fullMusicList.filter(m => !m._isDeleted);

    // 一组800个
    const groupSize = 800;
    const groupNum = Math.ceil(musicList.length / groupSize);

    for (let i = 0; i < groupNum; ++i) {
        const sliceResult = await musicSheetDB.transaction(
            "readonly",
            musicSheetDB.musicStore,
            async () => {
                return await musicSheetDB.musicStore.bulkGet(
                    musicList
                        .slice(i * groupSize, (i + 1) * groupSize)
                        .map((item) => [item.platform, item.id]),
                );
            },
        );

        tmpResult.push(...(sliceResult ?? []));
    }

    // 将元数据合并回去
    const finalMusicList = tmpResult.map((detail, index) => {
        if (!detail) return null;
        return {
            ...detail,
            _isDeleted: musicList[index]._isDeleted,
            _updatedAt: musicList[index]._updatedAt,
            _synced: musicList[index]._synced,
        };
    }).filter(Boolean);

    return {
        ...targetSheet,
        musicList: finalMusicList,
    } as IMusic.IMusicSheetItem;
}

/**
 * 某首歌是否被标记为喜欢
 * @param musicItem
 * @returns
 */
export function isFavoriteMusic(musicItem: IMusic.IMusicItem) {
    return favoriteMusicListIds.has(getMediaPrimaryKey(musicItem));
}

/** 导出所有歌单信息 */
export async function exportAllSheetDetails() {
    return await musicSheetDB.transaction(
        "readonly",
        musicSheetDB.musicStore,
        async () => {
            const allSheets = musicSheets;
            if (!allSheets) {
                return [];
            }
            const musicLists = await Promise.all(
                allSheets.map((sheet) =>
                    musicSheetDB.musicStore.bulkGet(
                        (sheet.musicList ?? []).map((item) => [item.platform, item.id]),
                    ),
                ),
            );

            const allSheetDetails = produce(allSheets, (draft) => {
                draft.forEach((sheet, index) => {
                    const mergedMusicList = [];
                    const baseList = sheet.musicList || [];
                    const details = musicLists[index] || [];
                    for (let i = 0; i < baseList.length; i++) {
                        if (details[i]) {
                            mergedMusicList.push({
                                ...details[i],
                                _isDeleted: baseList[i]._isDeleted,
                                _updatedAt: baseList[i]._updatedAt,
                                _synced: baseList[i]._synced,
                            });
                        } else {
                            mergedMusicList.push({
                                ...baseList[i],
                            });
                        }
                    }
                    sheet.musicList = mergedMusicList;
                });
            });

            return allSheetDetails;
        },
    );
}

/**
 * 物理删除歌单（用于彻底清理墓碑数据）
 */
export async function physicalRemoveSheet(sheetId: string) {
    try {
        if (sheetId === defaultSheet.id) return;
        const targetSheet = musicSheets.find(item => item.id === sheetId);
        if (!targetSheet) return;

        const allSongs = targetSheet.musicList || [];
        await musicSheetDB.transaction("rw", musicSheetDB.sheets, musicSheetDB.musicStore, async () => {
            const details = await musicSheetDB.musicStore.bulkGet(allSongs.map(s => [s.platform, s.id]));
            const needDelete: [string, string][] = [];
            const needUpdate: any[] = [];
            details.forEach(item => {
                if (!item) return;
                item[musicRefSymbol]--;
                if (item[musicRefSymbol] <= 0) needDelete.push([item.platform, item.id]);
                else needUpdate.push(item);
            });
            await musicSheetDB.musicStore.bulkDelete(needDelete);
            await musicSheetDB.musicStore.bulkPut(needUpdate);
            await musicSheetDB.sheets.delete(sheetId);
        });
        musicSheets = musicSheets.filter(it => it.id !== sheetId);
    } catch (e) {
        console.log(e);
    }
}

/**
 * 物理替换歌单的歌曲列表（用于 LWW 合并或 GC 清理歌曲墓碑）
 */
export async function physicalUpdateSheetMusicList(sheetId: string, newMusicList: any[]) {
    const targetSheet = musicSheets.find(item => item.id === sheetId);
    if (!targetSheet) return;

    const oldMusicList = targetSheet.musicList || [];
    const removedSongs = oldMusicList.filter(oldS => !newMusicList.some(newS => isSameMedia(oldS, newS)));
    const addedSongs = newMusicList.filter(newS => !oldMusicList.some(oldS => isSameMedia(oldS, newS)));

    await musicSheetDB.transaction("rw", musicSheetDB.sheets, musicSheetDB.musicStore, async () => {
        // 处理移除的歌曲引用
        const remDetails = await musicSheetDB.musicStore.bulkGet(removedSongs.map(s => [s.platform, s.id]));
        const needDelete: [string, string][] = [];
        const needUpdate: any[] = [];
        remDetails.forEach(item => {
            if (!item) return;
            item[musicRefSymbol]--;
            if (item[musicRefSymbol] <= 0) needDelete.push([item.platform, item.id]);
            else needUpdate.push(item);
        });
        await musicSheetDB.musicStore.bulkDelete(needDelete);
        await musicSheetDB.musicStore.bulkPut(needUpdate);

        // 处理新增的歌曲引用
        const addDetails = await musicSheetDB.musicStore.bulkGet(addedSongs.map(s => [s.platform, s.id]));
        const needAdd: any[] = [];
        addDetails.forEach((item, idx) => {
            if (item) {
                item[musicRefSymbol]++;
                needAdd.push(item);
            } else {
                needAdd.push({ ...addedSongs[idx], [musicRefSymbol]: 1 });
            }
        });
        await musicSheetDB.musicStore.bulkPut(needAdd);

        await musicSheetDB.sheets.update(sheetId, { musicList: newMusicList });
    });
    targetSheet.musicList = newMusicList;
}

/**
 * 将所有存活数据的 _synced 标记为 true（推送云端成功后调用）
 */
export async function markAllSynced() {
    await musicSheetDB.transaction("rw", musicSheetDB.sheets, async () => {
        const all = await musicSheetDB.sheets.toArray();
        const updates = all.map(s => {
            s._synced = true;
            if (s.musicList) {
                s.musicList.forEach(m => m._synced = true);
            }
            return s;
        });
        await musicSheetDB.sheets.bulkPut(updates);
    });
    musicSheets.forEach(s => {
        s._synced = true;
        if (s.musicList) s.musicList.forEach(m => m._synced = true);
    });
}
