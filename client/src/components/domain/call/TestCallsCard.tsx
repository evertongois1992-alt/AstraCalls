import { useEffect, useState } from "react";
import { FlaskConical, Phone, PhoneIncoming } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { getApiKey } from "@/lib/auth";

// Teste da IA de cobrança: clientes simuladas, ligação só para os números de teste
// cadastrados na ponte de voz. Nada é gravado no BagTop. A ponte confere a mesma
// chave deste painel; os números de teste e as travas ficam todos do lado da ponte.
const BRIDGE_URL = String(
  (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_VOICE_BRIDGE_URL ||
    "https://mp8qwx4fgnwxbamc8i3ogxaf.38.52.128.2.sslip.io",
).replace(/\/+$/, "");

type Scenario = {
  key: string;
  title: string;
  summary: string;
  how_to_play: string;
  customer_name: string;
  cpf_last3: string;
  calls_you: boolean;
};

const call = async (path: string, body?: unknown) => {
  const r = await fetch(BRIDGE_URL + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-api-key": getApiKey() },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error(d.error || "Não foi possível falar com a IA de cobrança.");
  return d;
};

export const TestCallsCard = () => {
  const [state, setState] = useState<"loading" | "off" | "error" | "ready">("loading");
  const [error, setError] = useState("");
  const [phones, setPhones] = useState<string[]>([]);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [phoneIndex, setPhoneIndex] = useState(0);
  const [promises, setPromises] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    call("/test/scenarios")
      .then((d) => {
        setPhones(d.phones || []);
        setScenarios(d.scenarios || []);
        setState(d.enabled ? "ready" : "off");
      })
      .catch((e: Error) => {
        setError(e.message);
        setState("error");
      });
  }, []);

  const dial = async (s: Scenario) => {
    setBusy(s.key);
    try {
      const r = await call("/test/outbound", { scenario: s.key, phone_index: phoneIndex, promises });
      toast.success("Ligando para " + r.phone + " como " + s.customer_name + ". Atenda como a cliente.");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const arm = async (s: Scenario) => {
    setBusy(s.key);
    try {
      await call("/test/inbound", { scenario: s.key, promises });
      toast.success("Pronto. Nos próximos 20 minutos, a primeira ligação de um número de teste será atendida como " + s.customer_name + ".");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (state === "loading") return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FlaskConical className="h-4 w-4" />
          Teste da IA de cobrança
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state === "error" && <p className="text-sm text-muted-foreground">Teste indisponível: {error}</p>}
        {state === "off" && <p className="text-sm text-muted-foreground">Modo de teste desligado: falta cadastrar o número de teste na ponte de voz.</p>}
        {state === "ready" && (
          <>
            <p className="text-sm text-muted-foreground">
              Clientes inventadas. A IA só liga para os números de teste, e nada é gravado no BagTop.
            </p>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <label className="flex items-center gap-2">
                A IA liga para
                <select
                  className="rounded-md border bg-background px-2 py-1"
                  value={phoneIndex}
                  onChange={(e) => setPhoneIndex(Number(e.target.value))}
                >
                  {phones.map((p, i) => (
                    <option key={p + i} value={i}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2">
                <Switch checked={promises} onCheckedChange={setPromises} aria-label="Simular promessa ligada" />
                Simular promessa ligada
              </label>
            </div>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {scenarios.map((s) => (
                <div key={s.key} className="space-y-2 rounded-lg border p-3">
                  <div className="font-medium">{s.title}</div>
                  <p className="text-sm text-muted-foreground">{s.summary}</p>
                  <p className="text-xs text-muted-foreground">
                    Cliente: {s.customer_name} · CPF final {s.cpf_last3}
                  </p>
                  <p className="text-xs text-muted-foreground">Como testar: {s.how_to_play}</p>
                  {s.calls_you ? (
                    <Button size="sm" onClick={() => dial(s)} disabled={busy !== null}>
                      <Phone className="h-4 w-4" />
                      A IA liga para mim
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => arm(s)} disabled={busy !== null}>
                      <PhoneIncoming className="h-4 w-4" />
                      Eu ligo para a IA
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
};
