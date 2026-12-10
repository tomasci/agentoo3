import { useAtom } from 'jotai'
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
import { updateDrawerOpenAtom } from '../model/open-state'
import { readme } from '../model/readme'

/**
 * The repo's README, in a drawer: it is where the update instructions live,
 * and the places that announce a release (the bell's update row, the
 * System → Updates page) only have room to say there is one. Fully controlled
 * by `updateDrawerOpenAtom` — it renders no trigger of its own; those places
 * open it through `useOpenUpdateDrawer`.
 *
 * A side panel from the right (`swipeDirection="right"`), not the component's
 * bottom-sheet default. Wider than the shared 24rem side width, because the
 * README has wide code blocks and tables: up to 48rem (the reading width it
 * had as a bottom sheet), and always 3rem short of the left edge so a phone
 * still shows the backdrop beside it. The width repeats the shared
 * `data-[swipe-axis=x]:` and `data-[swipe-axis=x]:sm:` modifiers on purpose:
 * `cn` only drops the defaults when the modifiers match exactly, and a bare
 * `sm:` override loses to them on specificity.
 *
 * The scroll container is a plain `overflow-y-auto` element inside
 * `DrawerContent` (which is `overflow-hidden`), so the header and the close
 * button stay put while the text scrolls.
 */
export function UpdateReadmeDrawer() {
  const { t } = useTranslation()
  const [open, setOpen] = useAtom(updateDrawerOpenAtom)

  return (
    <Drawer open={open} onOpenChange={(next) => setOpen(next)} swipeDirection="right">
      <DrawerContent className="data-[swipe-axis=x]:[--drawer-content-width:min(48rem,calc(100%-3rem))] data-[swipe-axis=x]:sm:[--drawer-content-width:min(48rem,calc(100%-3rem))]">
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
          <div className="w-full p-4">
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
