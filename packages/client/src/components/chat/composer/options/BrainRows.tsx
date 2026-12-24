import { Check, ChevronRight, Cpu, KeyRound, RotateCcw, TriangleAlert } from "lucide-react";
import { accountLabel, providerFor, type SubscriptionStatus } from "@dispatch/shared";
import { useSubscriptions } from "../../../../stores/subscriptions.js";
import { MenuItem } from "../../../ui/Popover.js";
import { ConfigBackRow } from "../ConfigBackRow.js";
import type { ChatConfig } from "../useChatConfig.js";

type Provider = SubscriptionStatus["provider"];

/**
 * The model/agent list, at either density. The phone sheet cannot open the
 * toolbar's popover (that would be a popover inside the sheet — see
 * `useOptionsMenu`), so it shares these ROWS instead. A forked copy is
 * how two surfaces start disagreeing about which models a harness has.
 */
export function BrainRows({
  config,
  drilled,
  onDrill,
  close,
  dense,
}: {
  config: ChatConfig;
  /** The provider whose accounts are showing, or null for the list itself. */
  drilled: Provider | null;
  onDrill: (provider: Provider | null) => void;
  close: () => void;
  dense: boolean;
}) {
  const {
    harness,
    harnesses,
    unavailable,
    accounts,
    accountName,
    switchProvider,
    models,
    selectedModel,
    modelInherit,
    chooseModel,
  } = config;
  if (drilled) {
    return (
      <>
        <ConfigBackRow
          title={`${providerFor(drilled).label} account`}
          dense={dense}
          onBack={() => onDrill(null)}
        />
        <AccountRows
          config={config}
          provider={drilled}
          close={() => {
            onDrill(null);
            close();
          }}
          dense={dense}
        />
      </>
    );
  }
  return (
    <>
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Provider</div>
      {/* The chat's own provider when nothing registers it any more (its plugin
          is off or gone). Without this row the menu listed only the OTHER
          providers, so the one the chat is actually on — and the reason it
          won't run — was nowhere in the place you go to change it. */}
      {harness && !harnesses.some((h) => h.kind === harness) && (
        <MenuItem
          icon={<TriangleAlert />}
          dense={dense}
          active
          disabled
          hint="not available"
          title={unavailable?.message}
        >
          <span className="flex items-center gap-2">
            {providerFor(harness).label}
            <Check className="size-3 text-accent" />
          </span>
        </MenuItem>
      )}
      {harnesses.map((candidate) => {
        // A provider with a choice of accounts drills into them rather than
        // switching outright — picking the account IS the switch, so a bare
        // provider click would have to guess which login to run under.
        const own = accounts.filter((a) => a.provider === candidate.kind);
        const nested = candidate.runtime.available && own.length > 1;
        const active = candidate.kind === harness;
        return (
        <MenuItem
          key={candidate.kind}
          icon={<Cpu />}
          dense={dense}
          active={active}
          disabled={!candidate.runtime.available}
          title={candidate.runtime.version}
          hint={
            !candidate.runtime.available ? (
              "not installed"
            ) : nested ? (
              <span className="flex items-center gap-1">
                <span className="max-w-[96px] truncate">
                  {active && accountName ? accountName : `${own.length} accounts`}
                </span>
                <ChevronRight className="size-3" />
              </span>
            ) : (
              candidate.runtime.version
            )
          }
          onClick={() => {
            if (!candidate.runtime.available) return;
            if (nested) {
              void useSubscriptions.getState().load();
              onDrill(candidate.kind);
              return;
            }
            if (active) return;
            switchProvider(candidate.kind);
            close();
          }}
        >
          <span className="flex items-center gap-2 capitalize">
            {candidate.kind}
            {active && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
        );
      })}
      <div className="my-1 h-px bg-line" />
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">
        Model · {providerFor(harness).label}
      </div>
      <MenuItem
        icon={<RotateCcw />}
        hint={modelInherit.hint}
        dense={dense}
        active={modelInherit.active}
        onClick={() => {
          modelInherit.onSelect();
          close();
        }}
      >
        <span className="flex items-center gap-2">
          {modelInherit.label}
          {modelInherit.active && <Check className="size-3 text-accent" />}
        </span>
      </MenuItem>
      {models.map((m) => (
        <MenuItem
          key={m.value}
          icon={<Cpu />}
          hint={m.hint}
          title={m.description}
          dense={dense}
          active={m === selectedModel && !modelInherit.active}
          onClick={() => {
            chooseModel(m.value);
            close();
          }}
        >
          <span className="flex items-center gap-2">
            {m.label}
            {m === selectedModel && !modelInherit.active && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
      ))}
    </>
  );
}

/** One provider's accounts — the model menu's drilled-in page. */
function AccountRows({
  config: { accounts, account, chooseAccount },
  provider,
  close,
  dense,
}: {
  config: ChatConfig;
  provider: Provider;
  close: () => void;
  dense: boolean;
}) {
  return accounts
    .filter((a) => a.provider === provider)
    .map((a) => (
      <MenuItem
        key={a.id}
        icon={<KeyRound />}
        dense={dense}
        active={a.id === account?.id}
        disabled={!a.loggedIn}
        hint={!a.loggedIn ? "not logged in" : a.isDefault ? "default" : undefined}
        title={a.resolvedConfigDir}
        onClick={() => {
          chooseAccount(a);
          close();
        }}
      >
        <span className="flex items-center gap-2">
          {accountLabel(a)}
          {a.id === account?.id && <Check className="size-3 text-accent" />}
        </span>
      </MenuItem>
    ));
}
