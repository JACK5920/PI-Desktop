// The runtime split must not make internal state part of the public API.
import type { PluginRuntime } from "./plugin-runtime";

type PublicKeys =
  | "broadcastEvent"
  | "callRenderer"
  | "cancelSessionTools"
  | "deliverAgentEvent"
  | "deliverSocketEvent"
  | "deliverTurnEnded"
  | "devApproval"
  | "disposeAll"
  | "disposeWatchers"
  | "drainToasts"
  | "getAgentExtensions"
  | "getCommands"
  | "getComposerTransforms"
  | "getLoaded"
  | "getPluginSettings"
  | "getServiceStates"
  | "getSkills"
  | "getSpeechAdapter"
  | "getThemeVariableValue"
  | "getThemes"
  | "getTools"
  | "invokePanelBridge"
  | "invokeProviderOAuth"
  | "isWatchingDevPlugin"
  | "listLoaded"
  | "listOAuthProviders"
  | "listSpeechAdapters"
  | "loadFromPath"
  | "loadSkillBody"
  | "modelContextProviders"
  | "reloadDevPlugin"
  | "rendererDescriptor"
  | "resolveRendererSource"
  | "resolveThemeAsset"
  | "runComposerTransform"
  | "runSpeechAdapter"
  | "setPluginSettings"
  | "setScenicThemeBlur"
  | "setServices"
  | "submitManagedSession"
  | "triggerPluginShortcut"
  | "unload"
  | "watchDevPlugin";

type AssertNever<T extends never> = T;
type NoLeaks = AssertNever<Exclude<keyof PluginRuntime, PublicKeys>>;
type NoRemovals = AssertNever<Exclude<PublicKeys, keyof PluginRuntime>>;

// Explicit union of the keys used by the extracted modules. Each module narrows it further.
export interface RuntimeInternals {
  readonly assertEgress: PluginRuntime["assertEgress"];
  readonly assertFileWorkspace: PluginRuntime["assertFileWorkspace"];
  readonly assertHasOAuthProvider: PluginRuntime["assertHasOAuthProvider"];
  readonly assertPermission: PluginRuntime["assertPermission"];
  readonly assertSessionScope: PluginRuntime["assertSessionScope"];
  readonly assertSessionWriteScope: PluginRuntime["assertSessionWriteScope"];
  readonly assertSocketEgress: PluginRuntime["assertSocketEgress"];
  readonly auditFs: PluginRuntime["auditFs"];
  readonly browserSessionId: PluginRuntime["browserSessionId"];
  readonly busPublish: PluginRuntime["busPublish"];
  readonly busSubscribe: PluginRuntime["busSubscribe"];
  readonly busUnsubscribe: PluginRuntime["busUnsubscribe"];
  readonly cancelRestarts: PluginRuntime["cancelRestarts"];
  readonly captureFileWorkspace: PluginRuntime["captureFileWorkspace"];
  readonly clearComposerSuggestion: PluginRuntime["clearComposerSuggestion"];
  readonly clearContributions: PluginRuntime["clearContributions"];
  commands: PluginRuntime["commands"];
  readonly declaredServices: PluginRuntime["declaredServices"];
  readonly deleteRateExceeded: PluginRuntime["deleteRateExceeded"];
  devPlugins: PluginRuntime["devPlugins"];
  readonly dispatchHostCall: PluginRuntime["dispatchHostCall"];
  readonly disposePlugin: PluginRuntime["disposePlugin"];
  readonly disposeWatchers: PluginRuntime["disposeWatchers"];
  readonly externalThemeAsset: PluginRuntime["externalThemeAsset"];
  readonly fsRoot: PluginRuntime["fsRoot"];
  readonly getThemes: PluginRuntime["getThemes"];
  readonly handleChildExit: PluginRuntime["handleChildExit"];
  readonly handleChildMessage: PluginRuntime["handleChildMessage"];
  readonly hostApi: PluginRuntime["hostApi"];
  readonly inFlightTool: PluginRuntime["inFlightTool"];
  readonly isProtectedPath: PluginRuntime["isProtectedPath"];
  readonly loadFromPath: PluginRuntime["loadFromPath"];
  loaded: PluginRuntime["loaded"];
  readonly markServices: PluginRuntime["markServices"];
  readonly mcpCalls: PluginRuntime["mcpCalls"];
  readonly netDomains: PluginRuntime["netDomains"];
  readonly pluginDataDir: PluginRuntime["pluginDataDir"];
  readonly readActiveSession: PluginRuntime["readActiveSession"];
  readonly readSessionContext: PluginRuntime["readSessionContext"];
  readonly recordWrite: PluginRuntime["recordWrite"];
  readonly refuseAudio: PluginRuntime["refuseAudio"];
  readonly registerAgentExtensions: PluginRuntime["registerAgentExtensions"];
  readonly registerDeclaredShortcuts: PluginRuntime["registerDeclaredShortcuts"];
  readonly registerMcpServers: PluginRuntime["registerMcpServers"];
  readonly registerShortcut: PluginRuntime["registerShortcut"];
  readonly registerSkills: PluginRuntime["registerSkills"];
  readonly registerThemes: PluginRuntime["registerThemes"];
  readonly rejectPending: PluginRuntime["rejectPending"];
  reloading: PluginRuntime["reloading"];
  readonly remoteFsRead: PluginRuntime["remoteFsRead"];
  readonly requestFsConsent: PluginRuntime["requestFsConsent"];
  readonly resolveFsRequest: PluginRuntime["resolveFsRequest"];
  readonly resolveRegisteredFolderRequest: PluginRuntime["resolveRegisteredFolderRequest"];
  readonly restartAfterCrash: PluginRuntime["restartAfterCrash"];
  restarting: PluginRuntime["restarting"];
  restarts: PluginRuntime["restarts"];
  readonly revealWorkPanelView: PluginRuntime["revealWorkPanelView"];
  readonly runAgentComplete: PluginRuntime["runAgentComplete"];
  readonly scheduleHealthyReset: PluginRuntime["scheduleHealthyReset"];
  readonly sendToChild: PluginRuntime["sendToChild"];
  serviceStates: PluginRuntime["serviceStates"];
  services: PluginRuntime["services"];
  readonly sessionSource: PluginRuntime["sessionSource"];
  readonly setServiceState: PluginRuntime["setServiceState"];
  speechAdapters: PluginRuntime["speechAdapters"];
  readonly startServices: PluginRuntime["startServices"];
  readonly stopServices: PluginRuntime["stopServices"];
  readonly suggestComposer: PluginRuntime["suggestComposer"];
  readonly superviseCrash: PluginRuntime["superviseCrash"];
  readonly themeVariablesCss: PluginRuntime["themeVariablesCss"];
  themes: PluginRuntime["themes"];
  readonly toolInvocations: PluginRuntime["toolInvocations"];
  tools: PluginRuntime["tools"];
  readonly unload: PluginRuntime["unload"];
  watcher: PluginRuntime["watcher"];
}
