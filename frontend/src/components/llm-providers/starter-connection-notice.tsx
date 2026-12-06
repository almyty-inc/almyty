import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { connectProviderPath } from '@/components/llm-providers/paths'
import { allowanceText, type MaybeStarter } from '@/lib/starter-model'

/**
 * The starter connection, said plainly: almyty pays for it, this is how
 * much of the free allowance is left, and what to do when it runs out.
 * On the Models page and on the connection's own page.
 */
export function StarterConnectionNotice({ provider }: { provider: MaybeStarter & { configuration?: { model?: string } } }) {
  const allowance = provider.starterAllowance
  const model = provider.configuration?.model
  return (
    <Card data-testid="starter-allowance">
      <CardContent className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium">
            Free starter model{model ? <span className="font-mono font-normal text-muted-foreground"> {model}</span> : null}
          </p>
          <p className={allowance?.exhausted ? 'text-danger' : 'text-muted-foreground'} data-testid="starter-allowance-left">
            {allowance ? `${allowanceText(allowance)}. ` : ''}
            almyty pays for it so you can try agents right away.{' '}
            {allowance?.exhausted ? 'Connect your own provider to keep going.' : 'When it runs out, connect your own provider.'}
          </p>
        </div>
        <Button asChild variant={allowance?.exhausted ? 'default' : 'outline'} size="sm">
          <Link to={connectProviderPath()}>Connect your own provider</Link>
        </Button>
      </CardContent>
    </Card>
  )
}
