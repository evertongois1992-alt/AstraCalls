import { useEffect, useState } from "react";
import {
  CheckCircle2,
  FlaskConical,
  KeyRound,
  Loader2,
  Phone,
  PhoneIncoming,
  ShieldCheck,
  Trash2,
} from "lucide-react";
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

type ProviderStatus = {
  openai_configured?: boolean;
  key_storage_ready?: boolean;
  openai_model?: string;
  openai_backend?: string;
  openai_voice?: string;
  gemini_model?: string;
};

type Provider = "gemini" | "openai";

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

  const [provider, setProvider] = useState<Provider>("gemini");
  const [providerStatus, setProviderStatus] = useState<ProviderStatus>({});
  const [providerLoading, setProviderLoading] = useState(true);
  const [providerBusy, setProviderBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [providerMessage, setProviderMessage] = useState("");

  const refreshProviderStatus = async () => {
    const d = await call("/test/providers");
    setProviderStatus(d);
    if (!d.openai_configured) setProvider("gemini");
    return d as ProviderStatus;
  };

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

    call("/test/providers")
      .then((d) => setProviderStatus(d))
      .catch((e: Error) => setProviderMessage(e.message))
      .finally(() => setProviderLoading(false));
  }, []);

  const saveOpenAIKey = async () => {
    setProviderBusy("save");
    setProviderMessage("");
    try {
      const d = await call("/test/providers", { action: "save", api_key: apiKey.trim() });
      setProviderStatus(d);
      setApiKey("");
      setProviderMessage("Chave validada e salva com segurança no servidor.");
      toast.success("OpenAI conectada e chave salva.");
    } catch (e) {
      const message = (e as Error).message;
      setProviderMessage(message);
      toast.error(message);
    } finally {
      setProviderBusy(null);
    }
  };

  const testOpenAIConnection = async () => {
    setProviderBusy("test");
    setProviderMessage("");
    try {
      const d = await call("/test/providers", { action: "test" });
      setProviderStatus(d);
      setProviderMessage("Conexão com GPT-Live e backend validada.");
      toast.success("Conexão OpenAI validada.");
    } catch (e) {
      const message = (e as Error).message;
      setProviderMessage(message);
      toast.error(message);
    } finally {
      setProviderBusy(null);
    }
  };

  const removeOpenAIKey = async () => {
    setProviderBusy("remove");
    setProviderMessage("");
    try {
      const d = await call("/test/providers", { action: "remove" });
      setProviderStatus(d);
      setProvider("gemini");
      setApiKey("");
      setProviderMessage("Chave OpenAI removida do armazenamento protegido.");
      toast.success("Chave OpenAI removida.");
    } catch (e) {
      const message = (e as Error).message;
      setProviderMessage(message);
      toast.error(message);
    } finally {
      setProviderBusy(null);
    }
  };

  const dial = async (s: Scenario) => {
    setBusy(s.key);
    try {
      const r = await call("/test/outbound", {
        scenario: s.key,
        phone_index: phoneIndex,
        promises,
        provider,
      });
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
      await call("/test/inbound", { scenario: s.key, promises, provider });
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
        <section className="space-y-3 rounded-lg border p-3">
          <div className="flex items-center gap-2 font-medium">
            <KeyRound className="h-4 w-4" />
            Configuração da OpenAI
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {providerStatus.openai_configured ? (
              <span className="inline-flex items-center gap-1 text-emerald-600">
                <CheckCircle2 className="h-4 w-4" />
                Chave configurada
              </span>
            ) : (
              <span className="text-muted-foreground">Nenhuma chave OpenAI cadastrada</span>
            )}
            <span className="text-muted-foreground">·</span>
            <span className="text-muted-foreground">GPT-Live 1.1 + {providerStatus.openai_backend || "GPT-6.3 Astra"}</span>
          </div>
          <label htmlFor="openai-api-key" className="text-sm font-medium">
            Chave API da OpenAI
          </label>
          <input
            id="openai-api-key"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={
              providerStatus.openai_configured
                ? "Chave salva. Cole outra somente para substituir."
                : "Cole aqui sua chave sk-..."
            }
            autoComplete="new-password"
            spellCheck={false}
            disabled={providerBusy !== null || !providerStatus.key_storage_ready}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
          />
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
            A chave é validada antes de salvar e fica criptografada no servidor. Ela nunca é exibida novamente no painel.
          </p>
          {!providerLoading && providerStatus.key_storage_ready === false && (
            <p className="text-sm text-destructive">
              O armazenamento protegido da ponte ainda não está configurado. Não cole sua chave até essa configuração ser corrigida.
            </p>
          )}
          {providerMessage && (
            <p className="text-sm text-muted-foreground" role="status">
              {providerMessage}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={saveOpenAIKey}
              disabled={!apiKey.trim() || providerBusy !== null || !providerStatus.key_storage_ready}
            >
              {providerBusy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
              Salvar e validar chave
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={testOpenAIConnection}
              disabled={!providerStatus.openai_configured || providerBusy !== null}
            >
              {providerBusy === "test" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              Testar conexão
            </Button>
            {providerStatus.openai_configured && (
              <Button
                size="sm"
                variant="ghost"
                onClick={removeOpenAIKey}
                disabled={providerBusy !== null}
              >
                {providerBusy === "remove" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                Remover chave
              </Button>
            )}
          </div>
        </section>

        {state === "error" && <p className="text-sm text-muted-foreground">Teste indisponível: {error}</p>}
        {state === "off" && <p className="text-sm text-muted-foreground">Modo de teste desligado: falta cadastrar o número de teste na ponte de voz.</p>}
        {state === "ready" && (
          <>
            <p className="text-sm text-muted-foreground">
              Clientes inventadas. A IA só liga para os números de teste, e nada é gravado no BagTop.
            </p>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <label className="flex items-center gap-2">
                Provedor deste teste
                <select
                  className="rounded-md border bg-background px-2 py-1"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as Provider)}
                >
                  <option value="gemini">Gemini Live (atual)</option>
                  <option value="openai" disabled={!providerStatus.openai_configured}>
                    OpenAI GPT-Live 1.1 + GPT-6.3 Astra
                  </option>
                </select>
              </label>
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
            {provider === "openai" && (
              <p className="text-xs text-muted-foreground">
                Voz Bossa em português brasileiro. A OpenAI será usada somente nas ligações de teste selecionadas aqui; a produção continua no Gemini.
              </p>
            )}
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
