import type { Pool } from 'pg';

export interface HouseMemberFixture {
  readonly userId: string;
  readonly membershipId: string;
  readonly displayName: string;
  readonly sessionId: string;
  readonly sessionToken: string;
}

export interface HouseWithMemberFixture {
  readonly houseId: string;
  readonly name: string;
  readonly description: string;
  readonly member: HouseMemberFixture;
  readonly nonOwner: HouseMemberFixture;
}

export interface TwoHousesWithMembers {
  readonly first: HouseWithMemberFixture;
  readonly second: HouseWithMemberFixture;
  readonly switchingMember: {
    readonly userId: string;
    readonly displayName: string;
    readonly sessionId: string;
    readonly sessionToken: string;
    readonly firstMembershipId: string;
    readonly secondMembershipId: string;
  };
}

const world: TwoHousesWithMembers = {
  first: {
    houseId: '01941f29-7c00-7000-8000-000000000601',
    name: 'Knights at Dusk',
    description: 'Friendly games every week.',
    member: {
      userId: '01941f29-7c00-7000-8000-000000000611',
      membershipId: '01941f29-7c00-7000-8000-000000000621',
      displayName: 'Ada',
      sessionId: '01941f29-7c00-7000-8000-000000000631',
      sessionToken: 'bm-013-first-member-session-token-0001',
    },
    nonOwner: {
      userId: '01941f29-7c00-7000-8000-000000000613',
      membershipId: '01941f29-7c00-7000-8000-000000000623',
      displayName: 'Bea',
      sessionId: '01941f29-7c00-7000-8000-000000000633',
      sessionToken: 'bm-013-first-non-owner-session-token-0001',
    },
  },
  second: {
    houseId: '01941f29-7c00-7000-8000-000000000602',
    name: 'The Long Table',
    description: 'Correspondence over coffee.',
    member: {
      userId: '01941f29-7c00-7000-8000-000000000612',
      membershipId: '01941f29-7c00-7000-8000-000000000622',
      displayName: 'Grace',
      sessionId: '01941f29-7c00-7000-8000-000000000632',
      sessionToken: 'bm-013-second-member-session-token-001',
    },
    nonOwner: {
      userId: '01941f29-7c00-7000-8000-000000000614',
      membershipId: '01941f29-7c00-7000-8000-000000000624',
      displayName: 'Lin',
      sessionId: '01941f29-7c00-7000-8000-000000000634',
      sessionToken: 'bm-013-second-non-owner-session-token-001',
    },
  },
  switchingMember: {
    userId: '01941f29-7c00-7000-8000-000000000615',
    displayName: 'Mira',
    sessionId: '01941f29-7c00-7000-8000-000000000635',
    sessionToken: 'bm-017-multi-house-member-session-token-01',
    firstMembershipId: '01941f29-7c00-7000-8000-000000000625',
    secondMembershipId: '01941f29-7c00-7000-8000-000000000626',
  },
};

export async function twoHousesWithMembers(database: Pool): Promise<TwoHousesWithMembers> {
  const client = await database.connect();
  const createdAt = new Date('2026-08-30T00:00:00.000Z');
  try {
    await client.query('begin');
    await client.query(
      `insert into users (id, display_name, email, email_verified)
       values ($1, $2, 'ada-isolation@example.test', true),
              ($3, $4, 'bea-isolation@example.test', true),
              ($5, $6, 'grace-isolation@example.test', true),
              ($7, $8, 'lin-isolation@example.test', true),
              ($9, $10, 'mira-isolation@example.test', true)`,
      [
        world.first.member.userId,
        world.first.member.displayName,
        world.first.nonOwner.userId,
        world.first.nonOwner.displayName,
        world.second.member.userId,
        world.second.member.displayName,
        world.second.nonOwner.userId,
        world.second.nonOwner.displayName,
        world.switchingMember.userId,
        world.switchingMember.displayName,
      ],
    );

    for (const [
      house,
      ownerAuditId,
      memberAuditId,
      switchingMembershipId,
      switchingAuditId,
      role,
    ] of [
      [
        world.first,
        '01941f29-7c00-7000-8000-000000000641',
        '01941f29-7c00-7000-8000-000000000643',
        world.switchingMember.firstMembershipId,
        '01941f29-7c00-7000-8000-000000000645',
        'steward',
      ],
      [
        world.second,
        '01941f29-7c00-7000-8000-000000000642',
        '01941f29-7c00-7000-8000-000000000644',
        world.switchingMember.secondMembershipId,
        '01941f29-7c00-7000-8000-000000000646',
        'member',
      ],
    ] as const) {
      await client.query(
        `insert into houses
          (id, name, slug, description, emblem_seed, time_zone, owner_membership_id,
           member_cap, status, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 'Asia/Kolkata', null, 30, 'active', $6, $6)`,
        [
          house.houseId,
          house.name,
          `house-${house.houseId}`,
          house.description,
          `house:${house.houseId}`,
          createdAt,
        ],
      );
      await client.query(
        `insert into memberships
          (id, house_id, user_id, role, status, joined_at, created_at, updated_at)
         values ($1, $2, $3, 'owner', 'active', $4, $4, $4)`,
        [house.member.membershipId, house.houseId, house.member.userId, createdAt],
      );
      await client.query('update houses set owner_membership_id = $2 where id = $1', [
        house.houseId,
        house.member.membershipId,
      ]);
      await client.query(
        `insert into membership_audit
          (id, house_id, actor_membership_id, action, target_membership_id, metadata, created_at)
         values ($1, $2, $3, 'member_joined', $3, null, $4)`,
        [ownerAuditId, house.houseId, house.member.membershipId, createdAt],
      );
      await client.query(
        `insert into memberships
          (id, house_id, user_id, role, status, joined_at, created_at, updated_at)
         values ($1, $2, $3, 'member', 'active', $4, $4, $4)`,
        [house.nonOwner.membershipId, house.houseId, house.nonOwner.userId, createdAt],
      );
      await client.query(
        `insert into membership_audit
          (id, house_id, actor_membership_id, action, target_membership_id, metadata, created_at)
         values ($1, $2, $3, 'member_joined', $4, null, $5)`,
        [
          memberAuditId,
          house.houseId,
          house.member.membershipId,
          house.nonOwner.membershipId,
          createdAt,
        ],
      );
      await client.query(
        `insert into memberships
          (id, house_id, user_id, role, status, joined_at, created_at, updated_at)
         values ($1, $2, $3, $4, 'active', $5, $5, $5)`,
        [switchingMembershipId, house.houseId, world.switchingMember.userId, role, createdAt],
      );
      await client.query(
        `insert into membership_audit
          (id, house_id, actor_membership_id, action, target_membership_id, metadata, created_at)
         values ($1, $2, $3, 'member_joined', $4, null, $5)`,
        [
          switchingAuditId,
          house.houseId,
          house.member.membershipId,
          switchingMembershipId,
          createdAt,
        ],
      );
    }

    await client.query('commit');
    return world;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Remove this fixture's stable rows so E2E setup is rerunnable after an interrupted run. */
export async function resetTwoHousesWithMembers(database: Pool): Promise<void> {
  const houseIds = [world.first.houseId, world.second.houseId];
  const userIds = [
    world.first.member.userId,
    world.first.nonOwner.userId,
    world.second.member.userId,
    world.second.nonOwner.userId,
    world.switchingMember.userId,
  ];
  const client = await database.connect();
  try {
    await client.query('begin');
    await client.query('delete from invitations where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from nudge_deliveries where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from house_puzzles where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from puzzle_candidates where house_id = any($1::uuid[])', [
      houseIds,
    ]);
    await client.query('delete from analysis_jobs where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from outbox_events where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from moves where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from game_lifecycle_commands where house_id = any($1::uuid[])', [
      houseIds,
    ]);
    await client.query('delete from games where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from seasons where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from membership_audit where house_id = any($1::uuid[])', [houseIds]);
    await client.query(
      `update houses
          set status = 'deleted', deleted_at = now(), owner_membership_id = null
        where id = any($1::uuid[])`,
      [houseIds],
    );
    await client.query('delete from memberships where house_id = any($1::uuid[])', [houseIds]);
    await client.query('delete from houses where id = any($1::uuid[])', [houseIds]);
    await client.query('delete from users where id = any($1::uuid[])', [userIds]);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}
