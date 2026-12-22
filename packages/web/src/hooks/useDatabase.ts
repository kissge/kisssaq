import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { apiClient } from "../lib/apiClient";

import type { Row } from "../lib/types";

const defaultFolders = ["未分類"];
const defaultGenres = [
  "未分類",
  "アニメ・ゲーム",
  "スポーツ",
  "ライフスタイル・グルメ",
  "文化・芸術",
  "歴史・地理・社会",
  "理系学問",
  "芸能",
  "語学・文学",
];

type Database = {
  questions: Row[];
  folders: string[];
  genres: string[];
};

type StoredDatabase = Database & {
  userID: string;
  updatedAt: string | null;
};

export type SyncStatus = "idle" | "syncing" | "synced";

function readStoredValue<T>(key: string, fallback: T): T {
  try {
    const value = window.localStorage.getItem(key);
    return value ? (JSON.parse(value) as T) : fallback;
  } catch (error) {
    console.error(`Failed to read localStorage key "${key}".`, error);
    toast.error("ローカルデータの読み込みに失敗しました。");
    return fallback;
  }
}

function getUserID(): string {
  const stored = window.localStorage.getItem("userID");
  if (stored) {
    return stored;
  }

  const userID = crypto.randomUUID();
  window.localStorage.setItem("userID", userID);
  return userID;
}

function getJSTNow(): string {
  return new Date().toLocaleString("sv-SE", {
    timeZone: "Asia/Tokyo",
    hour12: false,
  });
}

function parseJST(value: string | null): number {
  if (!value) {
    return 0;
  }

  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  return Date.parse(normalized.endsWith("+09:00") ? normalized : `${normalized}+09:00`);
}

function readLocalDatabase(): StoredDatabase {
  return {
    questions: readStoredValue<Row[]>("q", []),
    folders: readStoredValue<string[]>("f", defaultFolders),
    genres: readStoredValue<string[]>("g", defaultGenres),
    userID: getUserID(),
    updatedAt: readStoredValue<string | null>("updatedAt", null) ?? getJSTNow(),
  };
}

function writeLocalDatabase(database: StoredDatabase): void {
  try {
    window.localStorage.setItem("q", JSON.stringify(database.questions));
    window.localStorage.setItem("f", JSON.stringify(database.folders));
    window.localStorage.setItem("g", JSON.stringify(database.genres));
    window.localStorage.setItem("userID", database.userID);
    window.localStorage.setItem("updatedAt", JSON.stringify(database.updatedAt));
  } catch (error) {
    console.error("Failed to write database to localStorage.", error);
    toast.error("データの保存に失敗しました。");
  }
}

async function writeRemoteDatabase(database: StoredDatabase): Promise<boolean> {
  try {
    const response = await apiClient.question[":id"].$put({
      param: { id: database.userID },
      json: {
        db: {
          q: database.questions.map(([q, a, f, g, comment, flag]) => [
            q,
            a,
            f ?? null,
            g ?? null,
            comment ?? null,
            flag ?? null,
          ]),
          f: database.folders,
          g: database.genres,
        },
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to save remote database: ${response.status}`);
    }

    const result = await response.json();
    writeLocalDatabase({ ...database, updatedAt: result.updatedAt });
    return true;
  } catch (error) {
    console.error("Failed to save remote database.", error);
    toast.error("サーバーへのデータ保存に失敗しました。");
    return false;
  }
}

export function useDatabase(unlocked: boolean) {
  const [userID, setUserID] = useState("");
  const [database, setDatabase] = useState<Database>({
    questions: [],
    folders: defaultFolders,
    genres: defaultGenres,
  });
  const [loading, setLoading] = useState(true);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const forceRemoteSync = useRef(false);
  const syncRequest = useRef(0);
  const syncTimers = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    return () => {
      syncTimers.current.forEach(clearTimeout);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      const shouldForceRemoteSync = forceRemoteSync.current;
      forceRemoteSync.current = false;
      const storedUpdatedAt = window.localStorage.getItem("updatedAt");
      const local = readLocalDatabase();
      let selected = local;

      if (storedUpdatedAt === null || storedUpdatedAt === "null") {
        writeLocalDatabase(local);
      }

      if (unlocked) {
        try {
          const response = await apiClient.question[":id"].$get({ param: { id: local.userID } });

          if (response.ok) {
            const remote = await response.json();
            if (shouldForceRemoteSync || parseJST(remote.updatedAt) > parseJST(local.updatedAt)) {
              selected = {
                ...local,
                questions: remote.db.q as Row[],
                folders: remote.db.f,
                genres: remote.db.g,
                updatedAt: remote.updatedAt,
              };
              writeLocalDatabase(selected);
              toast.success("クラウドから最新のデータを取得しました。");
            }
          } else if (response.status !== 404) {
            throw new Error(`Failed to fetch remote database: ${response.status}`);
          }
        } catch (error) {
          console.error("Failed to synchronize remote database.", error);
          toast.error("サーバーからのデータ取得に失敗しました。ローカルデータを使用します。");
        }
      }

      if (!cancelled) {
        setDatabase({
          questions: selected.questions,
          folders: selected.folders,
          genres: selected.genres,
        });
        setUserID(local.userID);
        setLoading(false);
      }
    }

    void load();

    return () => {
      cancelled = true;
    };
  }, [unlocked, userID]);

  function updateDatabase<K extends keyof Database>(key: K, value: Database[K]) {
    const local = readLocalDatabase();
    const updated = {
      ...local,
      [key]: value,
      updatedAt: getJSTNow(),
    } as StoredDatabase;
    setDatabase((current) => ({ ...current, [key]: value }));
    writeLocalDatabase(updated);

    if (unlocked) {
      pushToRemote(updated);
    }
  }

  function pushToRemote(updated: StoredDatabase) {
    const request = ++syncRequest.current;
    syncTimers.current.forEach(clearTimeout);
    syncTimers.current = [];
    setSyncStatus("syncing");
    void writeRemoteDatabase(updated).then((success) => {
      if (request === syncRequest.current) {
        if (!success) {
          setSyncStatus("idle");
          return;
        }

        const showSuccessTimer = setTimeout(() => {
          if (request === syncRequest.current) {
            setSyncStatus("synced");
          }
        }, 500);
        syncTimers.current.push(showSuccessTimer);
      }
    });
  }

  async function ensureSynced() {
    if (!unlocked || loading) {
      return;
    }

    const local = readLocalDatabase();
    try {
      const response = await apiClient.question[":id"].$get({ param: { id: local.userID } });

      if (response.status === 404) {
        pushToRemote(local);
        return;
      }

      if (!response.ok) {
        throw new Error(`Failed to fetch remote database: ${response.status}`);
      }

      const remote = await response.json();
      const remoteUpdatedAt = parseJST(remote.updatedAt);
      const localUpdatedAt = parseJST(local.updatedAt);

      if (localUpdatedAt > remoteUpdatedAt) {
        pushToRemote(local);
      } else if (remoteUpdatedAt > localUpdatedAt) {
        const selected = {
          ...local,
          questions: remote.db.q as Row[],
          folders: remote.db.f,
          genres: remote.db.g,
          updatedAt: remote.updatedAt,
        };
        writeLocalDatabase(selected);
        setDatabase({
          questions: selected.questions,
          folders: selected.folders,
          genres: selected.genres,
        });
        toast.success("クラウドから最新のデータを取得しました。");
      }
    } catch (error) {
      console.error("Failed to verify remote database.", error);
      toast.error("クラウドとの同期状態の確認に失敗しました。");
    }
  }

  function changeUserID(nextUserID: string) {
    syncRequest.current++;
    syncTimers.current.forEach(clearTimeout);
    syncTimers.current = [];
    setSyncStatus("idle");
    forceRemoteSync.current = true;
    window.localStorage.removeItem("q");
    window.localStorage.removeItem("f");
    window.localStorage.removeItem("g");
    window.localStorage.removeItem("updatedAt");
    window.localStorage.setItem("userID", nextUserID);
    setDatabase({
      questions: [],
      folders: defaultFolders,
      genres: defaultGenres,
    });
    setLoading(true);
    setUserID(nextUserID);
  }

  return {
    ...database,
    userID,
    loading,
    syncStatus,
    changeUserID,
    ensureSynced,
    setQuestions: (value: Row[]) => updateDatabase("questions", value),
    setFolders: (value: string[]) => updateDatabase("folders", value),
    setGenres: (value: string[]) => updateDatabase("genres", value),
  };
}
