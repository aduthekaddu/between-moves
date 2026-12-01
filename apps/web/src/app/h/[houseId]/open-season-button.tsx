'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  openSeason,
  problemMessage,
  type ProblemDetails,
  type SeasonOpening,
  type SeasonOpeningProgress,
} from './season/season-opening';

/** [BM-019] Open a four-week Season with the Season page's starting values, in one press. */
export function OpenSeasonButton({
  houseId,
  timeZone,
  opening,
  progress: initialProgress,
  primary,
}: {
  readonly houseId: string;
  readonly timeZone: string;
  readonly opening: SeasonOpening;
  readonly progress: SeasonOpeningProgress;
  readonly primary: boolean;
}) {
  const router = useRouter();
  const [draftIdempotencyKey] = useState(() => crypto.randomUUID());
  const [progress, setProgress] = useState(initialProgress);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{
    readonly message: string;
    readonly pickDate: boolean;
  } | null>(null);

  async function open() {
    setPending(true);
    setError(null);
    try {
      await openSeason({
        houseId,
        timeZone,
        opening,
        progress,
        draftIdempotencyKey,
        onProgress: setProgress,
      });
      router.refresh();
    } catch (failure) {
      const problem = failure as ProblemDetails;
      setError({
        message: problemMessage(problem) ?? 'The Season did not open. Try again.',
        pickDate: problem.errors?._form !== undefined,
      });
      setPending(false);
    }
  }

  return (
    <div className="house-setup__action">
      <button
        type="button"
        className={primary ? 'house-guide__primary' : undefined}
        disabled={pending}
        onClick={() => void open()}
      >
        {pending ? 'Opening the Season…' : 'Open the Season'}
      </button>
      {error === null ? null : (
        <p role="alert">
          {error.message}
          {error.pickDate ? (
            <>
              {' '}
              <Link href={`/h/${encodeURIComponent(houseId)}/season`}>
                Choose the date on the Season page.
              </Link>
            </>
          ) : null}
        </p>
      )}
    </div>
  );
}
