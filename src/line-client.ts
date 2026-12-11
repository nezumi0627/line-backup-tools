import { Client, loginWithAuthToken, loginWithPassword } from "@vyline/protocol/stack";
import { MemoryStorage } from "@vyline/protocol/stack/storage";
import { saveCredentials, type Credentials } from "./credential-store.js";

const init = { device: "IOSIPAD" as const, endpoint: "legy-jp.line-apps.com" };

export async function loginAndStore(accountId: string, email: string, password: string): Promise<void> {
  const storage = new MemoryStorage();
  const client = await loginWithPassword({
    email,
    password,
    onPincodeRequest: (pin) => console.log(`LINEアプリで端末確認PINを入力してください: ${pin}`),
  }, { ...init, storage });
  const values = storage.getAll();
  const credentials: Credentials = {
    authToken: client.authToken,
    ...(typeof values.refreshToken === "string" ? { refreshToken: values.refreshToken } : {}),
    protocolState: values,
    mid: client.base.profile?.mid,
    deviceMode: "IOSIPAD",
  };
  await saveCredentials(accountId, credentials);
  console.log(`認証情報を保護して保存しました (${credentials.mid ?? "MID未確認"})`);
  const importedSelfKeys = Object.keys(values).filter((key) => /^e2eeKeys:\d+$/.test(key)).length;
  console.log(`LINE API鍵チェーンから検証・取り込みした自己鍵: ${importedSelfKeys}件`);
}

export async function restoreClient(credentials: Credentials): Promise<Client> {
  const storage = new MemoryStorage(credentials.protocolState as Record<string, string | number | boolean | null>);
  return loginWithAuthToken(credentials.authToken, { ...init, storage });
}
