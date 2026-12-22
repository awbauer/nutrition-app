/**
 * Number field for a value held as a number: the amount box (AmountEditor.tsx), recipe servings (Recipes.tsx) and
 * the target calculator (Targets.tsx).
 *
 * It keeps the typed text itself. Writing the parsed number back on each keystroke turned an empty box into "0" and
 * dropped the point from "1.", so decimals couldn't be typed. The first click selects the number, so typing replaces it.
 * Fields whose state is already a string (weigh-in, My foods) don't need this. Text rules: web/src/number-text.ts.
 */
import { useRef, useState } from 'preact/hooks';
import { cleanDecimal, numberText, parseNumber, sameNumber } from '../number-text';

export function NumberInput(props: {
  value: number;
  /** Called with 0 while the box is empty. */
  onChange: (n: number) => void;
  class?: string;
  /** Decimals shown for a converted value; typed text is left alone. */
  digits?: number;
  /** Allows a minus sign (the weekly goal rate). Stays a native number field, because the iPhone decimal keypad has no minus key. */
  signed?: boolean;
  'aria-label'?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const justFocused = useRef(false);
  // A value changed from outside (another unit picked, a + button) replaces the typed text.
  const text = draft != null && sameNumber(draft, props.value) ? draft : numberText(props.value, props.digits);

  const onInput = (el: HTMLInputElement) => {
    justFocused.current = false;
    const next = props.signed ? el.value : cleanDecimal(el.value);
    // Set directly too: when the cleaned text equals the last one, nothing re-renders to remove the stray character.
    if (next !== el.value) el.value = next;
    setDraft(next);
    props.onChange(parseNumber(next));
  };

  return (
    <input
      class={props.class}
      {...(props.signed ? { type: 'number', step: '0.05' } : { type: 'text', inputMode: 'decimal' as const, autoComplete: 'off' })}
      value={text}
      onInput={(e) => onInput(e.currentTarget)}
      onFocus={(e) => {
        justFocused.current = true;
        e.currentTarget.select();
      }}
      onClick={(e) => {
        // Safari drops the focus selection on mouse up. A drag selection is kept, and a second click places the caret.
        const el = e.currentTarget;
        if (justFocused.current && el.selectionStart === el.selectionEnd) el.select();
        justFocused.current = false;
      }}
      onBlur={() => setDraft(null)}
      aria-label={props['aria-label']}
    />
  );
}
