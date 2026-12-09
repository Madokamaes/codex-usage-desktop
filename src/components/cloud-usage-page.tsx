import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type Connection = { server: string; apiKey: string };
type CloudTokens = {
  totalTokens: number;
  cachedInputTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
};
type CloudTask = {
  threadId: string;
  deviceId: string;
  deviceName: string;
  tokens: CloudTokens | null;
  partial: boolean;
};
type Report = { collector: string; tasks: CloudTask[] };
type Registration = { task: string; deviceId: string; deviceName: string };

const addressKey = "cloud_usage_server";
const sessionKey = "cloud_usage_server_key";
const deviceKey = "cloud_usage_device_id";
const labelKey = "cloud_usage_device_name";
const inputStyle = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

function requestReport(connection: Connection, registration?: Registration) {
  return invoke<Report>("fetch_cloud_usage", { ...connection, registration });
}

export function CloudUsagePage() {
  const { t, i18n } = useTranslation();
  const [server, setServer] = useState(() => localStorage.getItem(addressKey) ?? "");
  const [apiKey, setApiKey] = useState(() => sessionStorage.getItem(sessionKey) ?? "");
  const [deviceName, setDeviceName] = useState(() => localStorage.getItem(labelKey) ?? "");
  const [task, setTask] = useState("");
  const [connection, setConnection] = useState<Connection | null>(() => {
    const savedServer = localStorage.getItem(addressKey);
    const savedKey = sessionStorage.getItem(sessionKey);
    return savedServer && savedKey ? { server: savedServer, apiKey: savedKey } : null;
  });
  const [report, setReport] = useState<Report | null>(null);
  const [captureStatus, setCaptureStatus] = useState("local_disabled");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef(0);

  useEffect(() => {
    if (report?.collector !== "local") return;
    let active = true;
    const refreshStatus = () => {
      void invoke<string>("cloud_capture_status").then((value) => {
        if (active) setCaptureStatus(value);
      }).catch(() => {});
    };
    refreshStatus();
    const timer = window.setInterval(refreshStatus, 4_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [report?.collector]);

  useEffect(() => {
    if (!connection) return;
    let active = true;
    async function refresh(config: Connection) {
      const id = ++requestId.current;
      try {
        const next = await requestReport(config);
        if (active && id === requestId.current) {
          setReport(next);
          setError((current) => current === "cloud_request" ? "" : current);
        }
      } catch (failure) {
        if (active && id === requestId.current && typeof failure === "string") setError(failure);
      }
    }
    void refresh(connection);
    const timer = window.setInterval(() => void refresh(connection), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [connection]);

  async function connect(event: FormEvent) {
    event.preventDefault();
    const next = { server: server.trim(), apiKey: apiKey.trim() };
    setBusy(true);
    setError("");
    try {
      const data = await requestReport(next);
      if (connection && (connection.server !== next.server || connection.apiKey !== next.apiKey)) {
        await invoke("set_cloud_capture", { ...connection, enabled: false });
        setCaptureStatus("local_disabled");
      }
      localStorage.setItem(addressKey, next.server);
      sessionStorage.setItem(sessionKey, next.apiKey);
      requestId.current++;
      setConnection(next);
      setReport(data);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "cloud_request");
    } finally {
      setBusy(false);
    }
  }

  async function register(event: FormEvent) {
    event.preventDefault();
    if (!connection) return;
    const name = deviceName.trim();
    if (!name) {
      setError("invalid_task");
      return;
    }
    const deviceId = localStorage.getItem(deviceKey) ?? crypto.randomUUID();
    localStorage.setItem(deviceKey, deviceId);
    setBusy(true);
    setError("");
    try {
      const next = await requestReport(connection, { task: task.trim(), deviceId, deviceName: name });
      localStorage.setItem(labelKey, name);
      requestId.current++;
      setReport(next);
      setTask("");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "cloud_request");
    } finally {
      setBusy(false);
    }
  }

  async function toggleCapture() {
    if (!connection) return;
    const enabled = captureStatus === "local_disabled";
    setBusy(true);
    setError("");
    try {
      await invoke("set_cloud_capture", { ...connection, enabled });
      setCaptureStatus(enabled ? "local_waiting" : "local_disabled");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "cloud_request");
    } finally {
      setBusy(false);
    }
  }

  const format = new Intl.NumberFormat(i18n.resolvedLanguage ?? i18n.language);
  const devices = new Map<string, { name: string; total: number; recorded: number; incomplete: number }>();
  for (const row of report?.tasks ?? []) {
    const summary = devices.get(row.deviceId) ?? { name: row.deviceName, total: 0, recorded: 0, incomplete: 0 };
    if (row.tokens !== null) {
      summary.total += row.tokens.totalTokens;
      summary.recorded++;
    }
    if (row.tokens === null || row.partial) summary.incomplete++;
    devices.set(row.deviceId, summary);
  }

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>{t("cloud_usage.title")}</CardTitle>
          <CardDescription>{t("cloud_usage.description")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(event) => void connect(event)} className="grid items-end gap-3 sm:grid-cols-[2fr_1fr_auto]">
            <label className="space-y-1 text-sm">
              <span>{t("cloud_usage.server")}</span>
              <input className={inputStyle} name="cloud-server" type="url" required value={server} placeholder="https://usage.example.com"
                onChange={(event) => setServer(event.target.value)} />
            </label>
            <label className="space-y-1 text-sm">
              <span>{t("cloud_usage.key")}</span>
              <input className={inputStyle} name="cloud-key" type="password" required value={apiKey} autoComplete="off"
                onChange={(event) => setApiKey(event.target.value)} />
            </label>
            <Button disabled={busy} type="submit">{t("cloud_usage.connect")}</Button>
          </form>
          {error && <p className="mt-3 text-sm text-destructive" role="alert">{t(`cloud_usage.errors.${error}`, { defaultValue: t("cloud_usage.errors.cloud_request") })}</p>}
        </CardContent>
      </Card>

      {connection && report && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{t("cloud_usage.register")}</CardTitle>
              <CardDescription>{t("cloud_usage.registration_note")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <form onSubmit={(event) => void register(event)} className="grid items-end gap-3 sm:grid-cols-[1fr_2fr_auto]">
                <label className="space-y-1 text-sm">
                  <span>{t("cloud_usage.device")}</span>
                  <input className={inputStyle} name="cloud-device" required maxLength={60} value={deviceName}
                    onChange={(event) => setDeviceName(event.target.value)} />
                </label>
                <label className="space-y-1 text-sm">
                  <span>{t("cloud_usage.task")}</span>
                  <input className={inputStyle} name="cloud-task" required maxLength={1024} value={task}
                    onChange={(event) => setTask(event.target.value)} />
                </label>
                <Button disabled={busy} type="submit">{t("cloud_usage.add")}</Button>
              </form>
              <div className="flex flex-wrap items-center gap-3">
                {report.collector === "local" && (
                  <Button data-testid="cloud-capture-toggle" variant="secondary" disabled={busy} onClick={() => void toggleCapture()}>
                    {t(captureStatus === "local_disabled" ? "cloud_usage.start_capture" : "cloud_usage.stop_capture")}
                  </Button>
                )}
                <p role="status" className="text-sm text-muted-foreground">
                  {t(`cloud_usage.collector.${report.collector === "local" ? captureStatus : report.collector}`,
                    { defaultValue: t("cloud_usage.collector.cloud_unavailable") })}
                </p>
              </div>
            </CardContent>
          </Card>

          {devices.size > 0 && (
            <div className="grid gap-3 sm:grid-cols-2">
              {[...devices].map(([id, summary]) => (
                <Card key={id}>
                  <CardHeader className="gap-1">
                    <CardDescription>{summary.name}</CardDescription>
                    <CardTitle>{summary.recorded > 0 ? format.format(summary.total) : "—"} <span className="text-sm font-normal">Token</span></CardTitle>
                    <CardDescription>{t("cloud_usage.incomplete", { count: summary.incomplete })}</CardDescription>
                  </CardHeader>
                </Card>
              ))}
            </div>
          )}

          <Card>
            <CardHeader>
              <CardTitle>{t("cloud_usage.tasks")}</CardTitle>
              <CardDescription>{t("cloud_usage.coverage_note")}</CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              {report.tasks.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("cloud_usage.empty")}</p>
              ) : (
                <table className="w-full text-left text-sm">
                  <thead className="text-muted-foreground">
                    <tr>
                      {["task", "device", "input", "cached", "output", "reasoning", "total", "status"].map((key) => (
                        <th className="px-2 pb-2 font-medium" key={key} scope="col">{t(`cloud_usage.${key}`)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.tasks.map((row) => (
                      <tr key={row.threadId} className="border-t">
                        <td className="px-2 py-2 font-mono text-xs" title={row.threadId}>{row.threadId.slice(0, 8)}</td>
                        <td className="px-2 py-2">{row.deviceName}</td>
                        {[
                          row.tokens?.inputTokens, row.tokens?.cachedInputTokens, row.tokens?.outputTokens,
                          row.tokens?.reasoningOutputTokens, row.tokens?.totalTokens,
                        ].map((value, index) => (
                          <td className="px-2 py-2 tabular-nums" key={index}>{value == null ? "—" : format.format(value)}</td>
                        ))}
                        <td className="px-2 py-2">{t(row.tokens === null ? "cloud_usage.missing" : row.partial ? "cloud_usage.partial" : "cloud_usage.recorded")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
