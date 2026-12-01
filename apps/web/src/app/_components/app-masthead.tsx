import Link from 'next/link';
import { BrandMark } from './brand-mark';

export type HouseSection = 'shelf' | 'season' | 'puzzles' | 'members' | 'game' | 'night';

/**
 * One masthead for every House page: the mark, where you are, and the rooms of a House.
 * Night pages use the dark tone. [BM-050] The account link sits apart from the rooms.
 */
export function AppMasthead({
  houseId,
  houseName,
  current,
  tone = 'day',
}: {
  readonly houseId: string;
  readonly houseName?: string;
  readonly current: HouseSection;
  readonly tone?: 'day' | 'night';
}) {
  const base = `/h/${encodeURIComponent(houseId)}`;
  const rooms = [
    { id: 'shelf', label: 'Games', href: base },
    { id: 'season', label: 'Season', href: `${base}/season` },
    { id: 'puzzles', label: 'Puzzles', href: `${base}/puzzles` },
    { id: 'members', label: 'Members', href: `${base}/members` },
  ] as const;
  return (
    <header className="app-masthead" data-tone={tone}>
      <Link className="app-masthead__brand" href={base}>
        <BrandMark className="app-masthead__mark" />
        <span className="app-masthead__names">
          <span className="app-masthead__product">Between Moves</span>
          {houseName === undefined ? null : (
            <span className="app-masthead__house">{houseName}</span>
          )}
        </span>
      </Link>
      <nav className="app-masthead__nav" aria-label="House">
        {rooms.map((room) => (
          <Link
            key={room.id}
            href={room.href}
            aria-current={current === room.id ? 'page' : undefined}
          >
            {room.label}
          </Link>
        ))}
      </nav>
      <Link className="app-masthead__account" href="/account">
        Account
      </Link>
    </header>
  );
}
