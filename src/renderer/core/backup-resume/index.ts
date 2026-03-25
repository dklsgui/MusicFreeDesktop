import MusicSheet from "../music-sheet";
import AppConfig from "@shared/app-config/renderer";
import { AuthType, createClient } from "webdav";
import { toast } from "react-toastify";
import { i18n } from "@/shared/i18n/renderer";

/**
 * 恢复
 * @param data 数据
 * @param overwrite 是否覆写歌单
 */
async function resume(data: string | Record<string, any>, overwrite?: boolean) {
    const dataObj = typeof data === "string" ? JSON.parse(data) : data;

    const currentSheets = MusicSheet.frontend.getAllSheets();
    const allSheets: IMusic.IMusicSheetItem[] = dataObj.musicSheets;

    for (const sheet of allSheets) {
        // 特殊处理默认歌单
        if (sheet.id === MusicSheet.defaultSheet.id) {
            if (overwrite) {
                await MusicSheet.frontend.clearSheet(MusicSheet.defaultSheet.id);
            }
            await MusicSheet.frontend.addMusicToFavorite(sheet.musicList);
            continue;
        }

        // 查找本地是否存在同名歌单
        const existingSheet = currentSheets.find(s => s.title === sheet.title && s.id !== MusicSheet.defaultSheet.id);

        if (existingSheet) {
            if (overwrite) {
                // 覆写模式：清空现有歌单，再添加
                await MusicSheet.frontend.clearSheet(existingSheet.id);
            }
            // 追加模式或覆写模式：将云端歌曲加入已存在的同名歌单
            await MusicSheet.frontend.addMusicToSheet(sheet.musicList, existingSheet.id);
        } else {
            // 本地不存在同名歌单：新建歌单并添加歌曲
            const newSheet = await MusicSheet.frontend.addSheet(sheet.title);
            await MusicSheet.frontend.addMusicToSheet(sheet.musicList, newSheet.id);
        }
    }

    // 覆写模式下，删除本地存在但云端不存在的额外歌单
    if (overwrite) {
        const cloudSheetTitles = new Set(allSheets.map(s => s.title));
        for (const sheet of currentSheets) {
            if (sheet.id !== MusicSheet.defaultSheet.id && !cloudSheetTitles.has(sheet.title)) {
                await MusicSheet.frontend.removeSheet(sheet.id);
            }
        }
    }
}

/**
 * 自动同步Webdav备份
 */
async function syncBackup() {
    const url = AppConfig.getConfig("backup.webdav.url");
    const username = AppConfig.getConfig("backup.webdav.username");
    const password = AppConfig.getConfig("backup.webdav.password");

    try {
        if (!AppConfig.getConfig("backup.webdav.autoSync")) {
            return;
        }

        if (
            url && username && password
        ) {
            const client = createClient(url, {
                authType: AuthType.Password,
                username: username,
                password: password,
            });
            const sheetDetails =
                await MusicSheet.frontend.exportAllSheetDetails();
            const backUp = JSON.stringify(
                {
                    musicSheets: sheetDetails,
                },
                undefined,
                0,
            );
            if (!(await client.exists("/MusicFree"))) {
                await client.createDirectory("/MusicFree");
            }
            // 临时文件
            await client.putFileContents(
                "/MusicFree/MusicFreeBackup.json",
                backUp,
                {
                    overwrite: true,
                },
            );
            toast.success(i18n.t("settings.backup.webdav_backup_auto_sync_success"));
        } else {
            toast.error(i18n.t("settings.backup.webdav_data_not_complete"));
        }
    } catch (e) {
        toast.error(
            i18n.t("settings.backup.webdav_backup_auto_sync_fail", {
                reason: e?.message,
            }),
        );
    }
}

let isSyncing = false;

/**
 * 自动同步webdav备份数据
 * @param updateRemote 是否更新远程备份数据
 */
async function autoSyncBackup(updateRemote: boolean) {
    if (isSyncing) return;

    const url = AppConfig.getConfig("backup.webdav.url");
    const username = AppConfig.getConfig("backup.webdav.username");
    const password = AppConfig.getConfig("backup.webdav.password");

    if (url && username && password && AppConfig.getConfig("backup.webdav.autoSync")) {
        isSyncing = true;
        try {
            const client = createClient(url, {
                authType: AuthType.Password,
                username: username,
                password: password,
            });
            const backupFileExists = await client.exists("/MusicFree/MusicFreeBackup.json");
            // 如果远程无备份文件，也不更新远程文件，则直接结束
            if (!backupFileExists && !updateRemote) {
                return;
            }

            // 如果远程文件存在，则判断是否需要更新本地数据
            // 如果本地有备份数据，且远程备份数据更新时间戳大于本地备份数据更新时间戳，则需要更新本地数据
            if (backupFileExists) {
                // 查看备份文件更新时间戳
                const backupFileStat = await client.stat("/MusicFree/MusicFreeBackup.json") as any;
                const backupTimestamp = (new Date(backupFileStat.lastmod)).getTime();
                const lastSyncTimestamp = AppConfig.getConfig("backup.webdav.lastSyncTimestamp");
                if (lastSyncTimestamp < backupTimestamp) {
                    // 远程有更新，需要拉取远程数据进行合并
                    const backupData = await client.getFileContents("/MusicFree/MusicFreeBackup.json", {
                        format: "text",
                    });
                    await resume(
                        backupData as string,
                        AppConfig.getConfig("backup.resumeBehavior") === "overwrite",
                    );
                    // 更新本地备份数据更新时间戳
                    AppConfig.setConfig({
                        "backup.webdav.lastSyncTimestamp": backupTimestamp,
                    });
                }
            }
            // 如果需要更新远程数据，则调用同步备份函数
            if (updateRemote) {
                await syncBackup();
                // 更新本地备份数据更新时间戳
                const backupFileStat = await client.stat("/MusicFree/MusicFreeBackup.json") as any;
                const backupTimestamp = (new Date(backupFileStat.lastmod)).getTime();
                AppConfig.setConfig({
                    "backup.webdav.lastSyncTimestamp": backupTimestamp,
                });
            }
        } finally {
            isSyncing = false;
        }
    }
}

const BackupResume = {
    resume,
    autoSyncBackup,
};
export default BackupResume;
