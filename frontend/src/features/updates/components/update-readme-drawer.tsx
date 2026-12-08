import { useTranslation } from 'react-i18next'
import { Markdown } from '@/shared/components'
import { Button } from '@/shared/ui/button'
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/shared/ui/drawer'
import { readme } from '../model/readme'

interface UpdateReadmeDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * The repo's README, in a drawer: it is where the instructions for updating by
 * hand live, for an install that cannot update itself or a reader who would
 * rather do it from a terminal. Controlled by the Updates page, which renders
 * the one button that opens it — it has no trigger of its own.
 *
 * The default bottom drawer rather than a side one: the README is long, with
 * wide code blocks and tables, and reads best at full width. The scroll
 * container is a plain `overflow-y-auto` element inside `DrawerContent` (which
 * is `overflow-hidden`), so the header and the close button stay put while the
 * text scrolls.
 */
export function UpdateReadmeDrawer({ open, onOpenChange }: UpdateReadmeDrawerProps) {
  const { t } = useTranslation()

  return (
    <Drawer open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('updates.drawerTitle')}</DrawerTitle>
          <DrawerDescription>{t('updates.drawerDescription')}</DrawerDescription>
        </DrawerHeader>
        <section
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable README with nothing of its own to activate — it still needs a stop in the tab order, the only way a keyboard user (no scroll wheel, no touch) can reach and scroll it when it has no link to land on.
          tabIndex={0}
          aria-label={t('updates.readmeLabel')}
          className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          <div className="mx-auto w-full max-w-3xl p-4">
            <Markdown>{readme}</Markdown>
          </div>
        </section>
        {/* The drawer is portalled out of `Shell`, so the safe-area padding
            that column carries does not reach it: without the inset the close
            button sits under the home indicator on a phone. */}
        <DrawerFooter className="pb-[calc(env(safe-area-inset-bottom)+1rem)]">
          <DrawerClose render={<Button type="button" variant="outline" />}>
            {t('updates.close')}
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
