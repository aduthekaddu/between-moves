import type {
  HouseHome,
  ReadHouseHomeDependencies,
  ReadHouseHomeQuery,
} from '@between-moves/domain';

export async function readHouseHome(
  query: ReadHouseHomeQuery,
  dependencies: ReadHouseHomeDependencies,
): Promise<HouseHome | null> {
  const context = await dependencies.authorizeHouseAction(
    { kind: 'view_house_content' },
    query.houseId,
    query.viewer,
  );

  return dependencies.houses.read(context);
}
