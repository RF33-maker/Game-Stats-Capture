import { ChevronRight, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { TargetLeague } from "@/components/single-games";

/** What the person picked: one of their leagues, a new one, or no league at all. */
export type GameHome = { leagueId: number } | "new" | "single";

/**
 * "Which league is this for?" Asked before a game exists, so it is saved in the
 * right league from the first play.
 */
export function StartGameDialog({ leagues, canCreateLeague, canStartSingle, busy, onPick, onClose }: {
  leagues: TargetLeague[];
  canCreateLeague: boolean;
  canStartSingle: boolean;
  /** The choice being set up, while the game is made. */
  busy: GameHome | null;
  onPick: (home: GameHome) => void;
  onClose: () => void;
}) {
  const busyLeague = typeof busy === "object" ? busy?.leagueId : null;
  return (
    <Dialog open onOpenChange={o => { if (!o && busy === null) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader className="text-left">
          <DialogTitle>Which league is this for?</DialogTitle>
          <DialogDescription>The game and its stats are saved there as you score.</DialogDescription>
        </DialogHeader>
        <div className="divide-y divide-border border-t border-border" data-testid="start-game-choices">
          {leagues.map(l => (
            <Choice key={l.id} title={l.name} testId="start-in-league" disabled={busy !== null} busy={busyLeague === l.id}
              detail={l.siteLeagueId ? "On the Swish site. Public once scoring starts." : "Private to the league's members."}
              onClick={() => onPick({ leagueId: l.id })} />
          ))}
          {canCreateLeague && (
            <Choice title="A new league" testId="start-in-new-league" disabled={busy !== null} busy={busy === "new"}
              detail="Name it, then set up this game in it." onClick={() => onPick("new")} />
          )}
          {canStartSingle && (
            <Choice title="No league, just this game" testId="start-single" disabled={busy !== null} busy={busy === "single"}
              detail="Private to you. You can move it into a league later." onClick={() => onPick("single")} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Choice({ title, detail, busy, disabled, testId, onClick }: {
  title: string; detail: string; busy: boolean; disabled: boolean; testId: string; onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} data-testid={testId}
      className="flex w-full items-center gap-3 py-3.5 text-left transition-colors hover:text-primary disabled:opacity-60">
      <span className="min-w-0 flex-1">
        <span className="block font-semibold">{title}</span>
        <span className="block text-sm text-muted-foreground">{detail}</span>
      </span>
      {busy ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
    </button>
  );
}
