import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Activity, AlertTriangle, CheckCircle2, Clock, RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

interface AggregatedError {
  integration: string;
  error_class: string;
  operation: string | null;
  occurrences: number;
  first_seen: string;
  last_seen: string;
  affected_users: number;
  avg_duration_ms: number | null;
}

interface AlertNotification {
  id: string;
  created_at: string;
  integration: string;
  error_class: string;
  occurrences: number;
  delivery_status: string;
  delivery_error: string | null;
  sent_to_phone: string | null;
}

interface RecentErrorRow {
  id: string;
  created_at: string;
  integration: string;
  operation: string | null;
  error_class: string | null;
  error_message: string | null;
  http_status: number | null;
  duration_ms: number | null;
  phone_number: string | null;
}

function formatRelativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "agora";
  if (mins < 60) return `${mins}min atrás`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h atrás`;
  return `${Math.floor(hours / 24)}d atrás`;
}

function errorClassBadgeVariant(cls: string | null): "default" | "destructive" | "secondary" | "outline" {
  switch (cls) {
    case "timeout":
    case "5xx":
    case "critical":
      return "destructive";
    case "rate-limit":
    case "4xx":
      return "default";
    case "fallback-triggered":
      return "secondary";
    default:
      return "outline";
  }
}

export function HealthDashboard() {
  const [aggregated, setAggregated] = useState<AggregatedError[]>([]);
  const [alerts, setAlerts] = useState<AlertNotification[]>([]);
  const [recentRaw, setRecentRaw] = useState<RecentErrorRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);

  const fetchData = async () => {
    setLoading(true);
    try {
      const [aggRes, alertsRes, rawRes] = await Promise.all([
        supabase
          .from("edge_errors_recent" as never)
          .select("*")
          .order("occurrences", { ascending: false })
          .limit(50),
        supabase
          .from("alert_notifications" as never)
          .select("id, created_at, integration, error_class, occurrences, delivery_status, delivery_error, sent_to_phone")
          .order("created_at", { ascending: false })
          .limit(20),
        supabase
          .from("edge_function_errors" as never)
          .select("id, created_at, integration, operation, error_class, error_message, http_status, duration_ms, phone_number")
          .order("created_at", { ascending: false })
          .limit(100),
      ]);

      if (!aggRes.error && aggRes.data) setAggregated(aggRes.data as unknown as AggregatedError[]);
      if (!alertsRes.error && alertsRes.data) setAlerts(alertsRes.data as unknown as AlertNotification[]);
      if (!rawRes.error && rawRes.data) setRecentRaw(rawRes.data as unknown as RecentErrorRow[]);
      setLastRefresh(new Date());
    } catch (e) {
      console.error("HealthDashboard fetch error:", e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
    const interval = setInterval(fetchData, 60000);
    return () => clearInterval(interval);
  }, []);

  const totalErrors24h = recentRaw.length;
  const errorsLastHour = recentRaw.filter((r) => Date.now() - new Date(r.created_at).getTime() < 60 * 60 * 1000).length;
  const uniqueUsers24h = new Set(recentRaw.map((r) => r.phone_number).filter(Boolean)).size;
  const hasCriticalAlerts = alerts.some((a) => a.delivery_status === "sent" && Date.now() - new Date(a.created_at).getTime() < 60 * 60 * 1000);

  return (
    <div className="space-y-6">
      {/* Summary cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground flex items-center gap-2">
              <Activity className="h-3 w-3" /> Erros 24h
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{totalErrors24h}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground flex items-center gap-2">
              <Clock className="h-3 w-3" /> Última hora
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className={`text-2xl font-bold ${errorsLastHour > 5 ? "text-destructive" : ""}`}>{errorsLastHour}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground flex items-center gap-2">
              <AlertTriangle className="h-3 w-3" /> Usuários afetados 24h
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{uniqueUsers24h}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground flex items-center gap-2">
              {hasCriticalAlerts ? (
                <AlertTriangle className="h-3 w-3 text-destructive" />
              ) : (
                <CheckCircle2 className="h-3 w-3 text-green-600" />
              )}{" "}
              Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className={`text-sm font-semibold ${hasCriticalAlerts ? "text-destructive" : "text-green-600"}`}>
              {hasCriticalAlerts ? "Com alertas" : "Saudável"}
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex justify-between items-center">
        <p className="text-xs text-muted-foreground">
          {lastRefresh ? `Atualizado ${formatRelativeTime(lastRefresh.toISOString())}` : ""}
          {" · auto-refresh a cada 60s"}
        </p>
        <Button size="sm" variant="outline" onClick={fetchData} disabled={loading}>
          <RefreshCcw className={`h-3 w-3 mr-1 ${loading ? "animate-spin" : ""}`} />
          Atualizar
        </Button>
      </div>

      {/* Agregados por tipo (view) */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Erros agrupados (últimas 24h)</CardTitle>
        </CardHeader>
        <CardContent>
          {aggregated.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4 text-center">Nenhum erro nas últimas 24h. Tudo saudável.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground border-b">
                  <tr>
                    <th className="text-left py-2 px-2">Integração</th>
                    <th className="text-left py-2 px-2">Tipo</th>
                    <th className="text-left py-2 px-2">Operação</th>
                    <th className="text-right py-2 px-2">Ocorrências</th>
                    <th className="text-right py-2 px-2">Usuários</th>
                    <th className="text-right py-2 px-2">Último</th>
                  </tr>
                </thead>
                <tbody>
                  {aggregated.map((row, i) => (
                    <tr key={i} className="border-b last:border-0">
                      <td className="py-2 px-2 font-medium">{row.integration}</td>
                      <td className="py-2 px-2">
                        <Badge variant={errorClassBadgeVariant(row.error_class)} className="text-xs">
                          {row.error_class}
                        </Badge>
                      </td>
                      <td className="py-2 px-2 text-muted-foreground text-xs">{row.operation || "—"}</td>
                      <td className="py-2 px-2 text-right font-mono">{row.occurrences}</td>
                      <td className="py-2 px-2 text-right">{row.affected_users}</td>
                      <td className="py-2 px-2 text-right text-xs text-muted-foreground">{formatRelativeTime(row.last_seen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Histórico de alertas enviados */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Alertas enviados (últimos 20)</CardTitle>
        </CardHeader>
        <CardContent>
          {alerts.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4 text-center">Nenhum alerta enviado ainda.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground border-b">
                  <tr>
                    <th className="text-left py-2 px-2">Quando</th>
                    <th className="text-left py-2 px-2">Tipo</th>
                    <th className="text-right py-2 px-2">Ocorr.</th>
                    <th className="text-left py-2 px-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {alerts.map((a) => (
                    <tr key={a.id} className="border-b last:border-0">
                      <td className="py-2 px-2 text-xs">{formatRelativeTime(a.created_at)}</td>
                      <td className="py-2 px-2">
                        <span className="text-xs">{a.integration}</span>
                        <Badge variant={errorClassBadgeVariant(a.error_class)} className="text-xs ml-1">
                          {a.error_class}
                        </Badge>
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-xs">{a.occurrences}</td>
                      <td className="py-2 px-2">
                        {a.delivery_status === "sent" ? (
                          <Badge variant="default" className="text-xs bg-green-600">
                            ✓ enviado
                          </Badge>
                        ) : (
                          <Badge variant="destructive" className="text-xs">
                            falhou
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Erros brutos recentes */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Últimos 100 erros (brutos)</CardTitle>
        </CardHeader>
        <CardContent>
          {recentRaw.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4 text-center">Nenhum erro registrado ainda.</p>
          ) : (
            <div className="max-h-96 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="text-xs text-muted-foreground border-b sticky top-0 bg-background">
                  <tr>
                    <th className="text-left py-2 px-2">Quando</th>
                    <th className="text-left py-2 px-2">Integração</th>
                    <th className="text-left py-2 px-2">Tipo</th>
                    <th className="text-left py-2 px-2">Mensagem</th>
                    <th className="text-right py-2 px-2">HTTP</th>
                    <th className="text-right py-2 px-2">ms</th>
                  </tr>
                </thead>
                <tbody>
                  {recentRaw.map((r) => (
                    <tr key={r.id} className="border-b last:border-0">
                      <td className="py-1 px-2 whitespace-nowrap">{formatRelativeTime(r.created_at)}</td>
                      <td className="py-1 px-2 font-medium whitespace-nowrap">{r.integration}</td>
                      <td className="py-1 px-2">
                        <Badge variant={errorClassBadgeVariant(r.error_class)} className="text-xs">
                          {r.error_class || "—"}
                        </Badge>
                      </td>
                      <td className="py-1 px-2 text-muted-foreground max-w-xs truncate" title={r.error_message || ""}>
                        {r.error_message || "—"}
                      </td>
                      <td className="py-1 px-2 text-right font-mono">{r.http_status || "—"}</td>
                      <td className="py-1 px-2 text-right font-mono">{r.duration_ms || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
