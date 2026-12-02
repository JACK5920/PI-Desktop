import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, type OmpToolInterceptorRule } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Button, Field, Textarea } from "../ui";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

type WorktreeExitPolicy = "keep" | "ask" | "remove" | "force";
type ProfileSettings = {
  defaultThinkingLevel: string | null;
  worktreeOnExit: WorktreeExitPolicy | null;
  toolInterceptorEnabled: boolean | null;
  toolInterceptorRules: OmpToolInterceptorRule[] | null;
  configPath: string;
};

const LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const WORKTREE_EXIT_POLICIES: readonly WorktreeExitPolicy[] = ["keep", "ask", "remove", "force"];

function isWorktreeExitPolicy(value: string): value is WorktreeExitPolicy {
  return WORKTREE_EXIT_POLICIES.includes(value as WorktreeExitPolicy);
}

export function OmpProfileSettings() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [profile, setProfile] = useState<ProfileSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [forceConfirmationPending, setForceConfirmationPending] = useState(false);
  const [toolInterceptorRulesDraft, setToolInterceptorRulesDraft] = useState("[]");
  const [toolInterceptorRulesError, setToolInterceptorRulesError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.getOmpProfileSettings();
      setProfile(next);
      setToolInterceptorRulesDraft(JSON.stringify(next.toolInterceptorRules ?? [], null, 2));
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : String(cause), { variant: "error" });
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => { void refresh(); }, [refresh]);

  const saveSettings = async (patch: {
    defaultThinkingLevel?: string | null;
    worktreeOnExit?: WorktreeExitPolicy | null;
    toolInterceptorEnabled?: boolean | null;
    toolInterceptorRules?: OmpToolInterceptorRule[] | null;
  }) => {
    setSaving(true);
    try {
      const result = await api.setOmpProfileSettings(patch);
      setProfile(result);
      if (Object.hasOwn(patch, "toolInterceptorRules")) {
        setToolInterceptorRulesDraft(JSON.stringify(result.toolInterceptorRules ?? [], null, 2));
      }
      showToast(t("settings.omp.profileSaved"), { variant: "success" });
      return true;
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : String(cause), { variant: "error" });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const saveThinkingLevel = async (value: string) => {
    await saveSettings({ defaultThinkingLevel: value === "engine" ? null : value });
  };

  const requestWorktreeExitPolicy = (value: string) => {
    if (value === "engine") {
      setForceConfirmationPending(false);
      void saveSettings({ worktreeOnExit: null });
      return;
    }
    if (!isWorktreeExitPolicy(value)) return;
    if (value === "force") {
      setForceConfirmationPending(true);
      return;
    }
    setForceConfirmationPending(false);
    void saveSettings({ worktreeOnExit: value });
  };

  const confirmForceWorktreeExit = async () => {
    if (await saveSettings({ worktreeOnExit: "force" })) setForceConfirmationPending(false);
  };

  const saveToolInterceptorRules = async () => {
    setToolInterceptorRulesError(null);
    let parsed: unknown;
    try { parsed = JSON.parse(toolInterceptorRulesDraft); }
    catch {
      setToolInterceptorRulesError(t("settings.omp.profileToolInterceptorInvalid"));
      return;
    }
    if (!Array.isArray(parsed)) {
      setToolInterceptorRulesError(t("settings.omp.profileToolInterceptorInvalid"));
      return;
    }
    await saveSettings({ toolInterceptorRules: parsed as OmpToolInterceptorRule[] });
  };

  const restoreToolInterceptorRules = async () => {
    setToolInterceptorRulesError(null);
    await saveSettings({ toolInterceptorRules: null });
  };

  const openProfileConfig = async () => {
    if (!profile?.configPath) return;
    try { await api.fsReveal(profile.configPath); }
    catch (cause) { showToast(cause instanceof Error ? cause.message : String(cause), { variant: "error" }); }
  };

  const thinkingOptions = [
    { id: "engine", label: t("settings.omp.profileEngineDefault") },
    ...LEVELS.map((level) => ({ id: level, label: t(`settings.omp.thinking.${level}`) })),
  ];
  const worktreeExitOptions = [
    { id: "engine", label: t("settings.omp.profileWorktreeEngine") },
    { id: "keep", label: t("settings.omp.profileWorktreeKeep") },
    { id: "ask", label: t("settings.omp.profileWorktreeAsk") },
    { id: "remove", label: t("settings.omp.profileWorktreeRemove") },
    { id: "force", label: t("settings.omp.profileWorktreeForce") },
  ];
  const toolInterceptorOptions = [
    { id: "engine", label: t("settings.omp.profileEngineDefault") },
    { id: "enabled", label: t("settings.omp.profileToolInterceptorEnabled") },
    { id: "disabled", label: t("settings.omp.profileToolInterceptorDisabled") },
  ];
  const toolInterceptorValue = profile?.toolInterceptorEnabled === true
    ? "enabled"
    : profile?.toolInterceptorEnabled === false ? "disabled" : "engine";

  return <div className="settings-stack">
    <SettingsCard
      title={t("settings.omp.profileTitle")}
      description={t("settings.omp.profileDescription")}
    >
    <SettingsRow
      title={t("settings.omp.profileThinkingTitle")}
      description={t("settings.omp.profileThinkingDescription")}
      detail={profile ? t("settings.omp.profileAppliesToNewSessions") : undefined}
    >
      <SettingsMenuSelect
        value={profile?.defaultThinkingLevel ?? "engine"}
        options={thinkingOptions}
        label={t("settings.omp.profileThinkingTitle")}
        disabled={loading || saving}
        busy={saving}
        onChange={(value) => void saveThinkingLevel(value)}
      />
    </SettingsRow>
    <SettingsRow
      title={t("settings.omp.profileWorktreeTitle")}
      description={t("settings.omp.profileWorktreeDescription")}
      detail={profile ? t("settings.omp.profileAppliesToNewSessions") : undefined}
    >
      <SettingsMenuSelect
        value={profile?.worktreeOnExit ?? "engine"}
        options={worktreeExitOptions}
        label={t("settings.omp.profileWorktreeTitle")}
        disabled={loading || saving}
        busy={saving}
        onChange={requestWorktreeExitPolicy}
      />
    </SettingsRow>
    {forceConfirmationPending ? (
      <div className="omp-worktree-force-confirmation" role="alert">
        <p className="settings-error-text">{t("settings.omp.profileWorktreeForceWarning")}</p>
        <div className="settings-agent-engine-actions">
          <Button type="button" variant="primary" disabled={saving} onClick={() => void confirmForceWorktreeExit()}>
            {t("settings.omp.profileWorktreeForceConfirm")}
          </Button>
          <Button type="button" variant="secondary" disabled={saving} onClick={() => setForceConfirmationPending(false)}>
            {t("settings.omp.profileWorktreeForceCancel")}
          </Button>
        </div>
      </div>
    ) : null}
    <SettingsRow
      title={t("settings.omp.profileConfigTitle")}
      description={t("settings.omp.profileConfigDescription")}
      detail={profile?.configPath}
    >
      <Button type="button" variant="secondary" size="sm" disabled={loading || !profile?.configPath} onClick={() => void openProfileConfig()}>
        {t("settings.omp.profileOpenConfig")}
      </Button>
    </SettingsRow>
    </SettingsCard>
    <SettingsCard
      title={t("settings.omp.profileToolInterceptorTitle")}
      description={t("settings.omp.profileToolInterceptorDescription")}
    >
      <SettingsRow
        title={t("settings.omp.profileToolInterceptorEnabledTitle")}
        detail={profile ? t("settings.omp.profileAppliesToNewSessions") : undefined}
      >
        <SettingsMenuSelect
          value={toolInterceptorValue}
          options={toolInterceptorOptions}
          label={t("settings.omp.profileToolInterceptorEnabledTitle")}
          disabled={loading || saving}
          busy={saving}
          onChange={(value) => {
            const enabled = value === "engine" ? null : value === "enabled";
            void saveSettings({ toolInterceptorEnabled: enabled });
          }}
        />
      </SettingsRow>
      <div className="settings-omp-tool-interceptor-editor">
        <Field
          label={t("settings.omp.profileToolInterceptorRulesTitle")}
          hint={t("settings.omp.profileToolInterceptorRulesDescription")}
        >
          <Textarea
            className="settings-omp-tool-interceptor-json"
            value={toolInterceptorRulesDraft}
            rows={10}
            disabled={loading || saving}
            aria-invalid={Boolean(toolInterceptorRulesError)}
            aria-describedby={toolInterceptorRulesError ? "omp-tool-interceptor-error" : undefined}
            onChange={(event) => {
              setToolInterceptorRulesDraft(event.currentTarget.value);
              if (toolInterceptorRulesError) setToolInterceptorRulesError(null);
            }}
          />
        </Field>
        {toolInterceptorRulesError ? (
          <p className="settings-error-text" role="alert" id="omp-tool-interceptor-error">
            {toolInterceptorRulesError}
          </p>
        ) : null}
        <div className="settings-agent-engine-actions">
          <Button type="button" variant="primary" disabled={loading || saving} onClick={() => void saveToolInterceptorRules()}>
            {t("settings.omp.profileToolInterceptorSave")}
          </Button>
          <Button type="button" variant="secondary" disabled={loading || saving || !profile || profile.toolInterceptorRules === null} onClick={() => void restoreToolInterceptorRules()}>
            {t("settings.omp.profileToolInterceptorReset")}
          </Button>
        </div>
      </div>
    </SettingsCard>
  </div>;
}
