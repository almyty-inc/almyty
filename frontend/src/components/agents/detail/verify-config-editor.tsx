/**
 * Configure the autonomous agent's verifier panel, inline on the agent page
 * (it used to be a modal; create and configure flows live on the page).
 * Set enable/policy/triggers, whether a failed check sends the answer back
 * for fixes (off by default: the checker reports), the revision budget and
 * the cross-vendor checker list, each reviewer a provider + model from the
 * shared picker. Saves to agentConfig.verify via PATCH /agents/:id,
 * preserving the rest of agentConfig.
 */
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Plus, Trash2, Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { ModelPicker, asProviderList, firstUsableModel, useModelCards, useProviderList } from '@/components/model-picker'

import { agentsApi } from '@/lib/api'
import { useNotifications } from '@/store/app'
import type { Agent } from '@/types'
import { getApiErrorMessage } from '@/lib/api-error'
import { useLeaveGuard } from '@/hooks/use-leave-guard'

type Policy = 'all_pass' | 'majority' | 'any_fail_blocks'
type Trigger = 'on_final_output' | 'every_n_steps' | 'on_tool_result'
interface Checker { name: string; providerId: string; model: string; instructions: string }

const TRIGGERS: { id: Trigger; label: string }[] = [
  { id: 'on_final_output', label: 'On final output' },
  { id: 'every_n_steps', label: 'Every N steps (advisory)' },
  { id: 'on_tool_result', label: 'On tool result (advisory)' },
]

/** Mounted when the user starts editing, so it seeds from the saved agent each time. */
export function VerifyConfigEditor({ agent, onDone }: { agent: Agent; onDone: () => void }) {
  const queryClient = useQueryClient()
  const { success, error: errorNotif } = useNotifications()

  const providers = asProviderList(useProviderList().data)
  const cards = useModelCards().data ?? []

  const v = agent.agentConfig?.verify
  const [enabled, setEnabled] = useState(v?.enabled ?? false)
  const [policy, setPolicy] = useState<Policy>((v?.policy as Policy) ?? 'any_fail_blocks')
  // Off unless the agent turned it on: by default the checker only reports.
  const [revise, setRevise] = useState(v?.revise === true)
  // Off unless the agent turned it on: visitors get the answer without the check's note.
  const [markAnswer, setMarkAnswer] = useState(v?.markAnswer === true)
  const [maxReviseLoops, setMaxReviseLoops] = useState(v?.maxReviseLoops ?? 2)
  const [triggers, setTriggers] = useState<Trigger[]>((v?.triggers as Trigger[]) ?? ['on_final_output'])
  const [everyNSteps, setEveryNSteps] = useState(v?.everyNSteps ?? 5)
  const [checkers, setCheckers] = useState<Checker[]>(
    (v?.checkers ?? []).map((c) => ({
      name: c.name ?? '',
      providerId: c.providerId ?? '',
      model: c.model ?? '',
      instructions: c.instructions ?? '',
    })),
  )

  const toggleTrigger = (t: Trigger) =>
    setTriggers((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]))

  const setChecker = (i: number, patch: Partial<Checker>) =>
    setCheckers((cur) => cur.map((c, idx) => (idx === i ? { ...c, ...patch } : c)))

  const mutation = useMutation({
    mutationFn: () =>
      agentsApi.update(agent.id, {
        agentConfig: {
          ...(agent.agentConfig || {}),
          verify: {
            enabled,
            policy,
            revise,
            markAnswer,
            maxReviseLoops: Number(maxReviseLoops),
            triggers,
            everyNSteps: Number(everyNSteps),
            checkers: checkers
              .filter((c) => c.providerId)
              .map((c) => ({
                name: c.name.trim() || undefined,
                providerId: c.providerId,
                model: c.model.trim() || undefined,
                instructions: c.instructions.trim() || undefined,
              })),
          },
        },
      }),
    onSuccess: () => {
      success('Verification saved')
      queryClient.invalidateQueries({ queryKey: ['agent', agent.id] })
      onDone()
    },
    onError: (e: any) => errorNotif('Save failed', getApiErrorMessage(e)),
  })

  // Edited settings ask before a navigation throws them away. Cancel and a
  // save that lands both unmount the editor, so neither asks.
  const current = JSON.stringify({ enabled, policy, revise, markAnswer, maxReviseLoops, triggers, everyNSteps, checkers })
  const [seeded] = useState(current)
  const guard = useLeaveGuard(current !== seeded && !mutation.isPending)

  return (
    <section aria-label="Verification settings" className="space-y-4 rounded-md border p-3" data-testid="verify-config-editor">
      <p className="text-xs text-muted-foreground">
        A panel of reviewer models checks this agent&apos;s answers. Point each reviewer at a
        different provider to build a cross-vendor panel.
      </p>

      <div className="space-y-4">
          <div className="flex items-center justify-between">
            <Label htmlFor="verify-enabled">Enable verification</Label>
            <Switch id="verify-enabled" checked={enabled} onCheckedChange={setEnabled} />
          </div>

          {enabled && (
            <>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="verify-revise">Let the checker send the answer back for fixes</Label>
                  <Switch id="verify-revise" checked={revise} onCheckedChange={setRevise} />
                </div>
                <p className="text-xs text-muted-foreground" data-testid="verify-revise-help">
                  Off: the checker gives its verdict and reasons, and the answer goes out as written; the run says when
                  its check didn&apos;t pass. On: a failed check sends the answer back to be fixed, which can change
                  correct answers and costs a model call per round.
                </p>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="verify-mark-answer">Show the check&apos;s note with the answer</Label>
                  <Switch id="verify-mark-answer" checked={markAnswer} onCheckedChange={setMarkAnswer} />
                </div>
                <p className="text-xs text-muted-foreground" data-testid="verify-mark-answer-help">
                  Off: whoever receives the answer (a visitor, a channel, an API caller) gets it as the agent wrote it, and
                  the check&apos;s note is on the run only. On: an answer whose check didn&apos;t pass goes out with the note
                  above it.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="verify-merge-policy">Merge policy</Label>
                  <Select value={policy} onValueChange={(p) => setPolicy(p as Policy)}>
                    <SelectTrigger id="verify-merge-policy"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="any_fail_blocks">Any fail blocks</SelectItem>
                      <SelectItem value="majority">Majority</SelectItem>
                      <SelectItem value="all_pass">All pass</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {/* Also the budget of the explore-extract-patch strategy's own check, so it stays visible. */}
                <div className="space-y-1.5">
                  <Label htmlFor="max-loops">Max revise loops</Label>
                  <Input
                    id="max-loops"
                    type="number"
                    min={0}
                    value={maxReviseLoops}
                    onChange={(e) => setMaxReviseLoops(Number(e.target.value))}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label>Triggers</Label>
                {TRIGGERS.map((t) => (
                  <div key={t.id} className="flex items-center gap-2">
                    <Checkbox
                      id={`trig-${t.id}`}
                      checked={triggers.includes(t.id)}
                      onCheckedChange={() => toggleTrigger(t.id)}
                    />
                    <Label htmlFor={`trig-${t.id}`} className="text-sm font-normal">{t.label}</Label>
                    {t.id === 'every_n_steps' && triggers.includes('every_n_steps') && (
                      <Input
                        type="number"
                        min={1}
                        className="h-7 w-20 ml-2"
                        value={everyNSteps}
                        onChange={(e) => setEveryNSteps(Number(e.target.value))}
                      />
                    )}
                  </div>
                ))}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Reviewers</Label>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="gap-1"
                    onClick={() => {
                      // A new reviewer starts on a model that can be used now,
                      // never on a connection whose models cannot.
                      const start = firstUsableModel(providers, cards)
                      setCheckers((c) => [
                        ...c,
                        { name: '', providerId: start?.providerId ?? '', model: start?.model ?? '', instructions: '' },
                      ])
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" /> Add reviewer
                  </Button>
                </div>
                {checkers.length === 0 && (
                  <p className="text-xs text-muted-foreground">No reviewers yet — add at least one.</p>
                )}
                {checkers.map((c, i) => (
                  <div key={i} className="rounded border p-2 space-y-2">
                    <div className="flex items-center gap-2">
                      <Input
                        placeholder="Reviewer name"
                        className="h-8"
                        value={c.name}
                        onChange={(e) => setChecker(i, { name: e.target.value })}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive shrink-0"
                        aria-label="Remove reviewer"
                        onClick={() => setCheckers((cur) => cur.filter((_, idx) => idx !== i))}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                    <ModelPicker
                      idPrefix={`verify-reviewer-${i}`}
                      compact
                      modelOptional
                      value={{ providerId: c.providerId, model: c.model }}
                      onChange={(next) => setChecker(i, { providerId: next.providerId ?? '', model: next.model ?? '' })}
                    />
                    <Input
                      placeholder="Focus instructions (optional)"
                      className="h-8"
                      value={c.instructions}
                      onChange={(e) => setChecker(i, { instructions: e.target.value })}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
      </div>

      <div className="flex justify-end gap-2 border-t pt-3">
        <Button variant="outline" size="sm" onClick={onDone} disabled={mutation.isPending}>
          Cancel
        </Button>
        <Button size="sm" onClick={() => mutation.mutate()} disabled={mutation.isPending} className="gap-1.5">
          {mutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Save verification
        </Button>
      </div>
      {guard.element}
    </section>
  )
}