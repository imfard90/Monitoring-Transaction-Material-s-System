import { type AuthorizationUser, resolveWarehouseScope } from '@/lib/policies';
import { hasPermission } from '@/lib/policies/rbac';

export {
    deriveNteSoName,
    formatNteTransactionType,
    getNteConditionMeta,
    getNteOwnerMeta,
    getNteStatusMeta,
    NTE_TRANSACTION_TYPE_LABELS,
    type NteBadgeVariant,
    type NteScopeBucket,
    type NteStatusGroup,
    type NteStatusMeta,
    type NteTabKey,
    type NteViewMode,
    sanitizeNteLabel,
} from './nte-stock-presentation';

export type NteWarehouseAccess =
    | {
          kind: 'all';
          warehouseIds: null;
          includeUnmappedDistrict: true;
          isStaff: false;
      }
    | {
          kind: 'scoped';
          warehouseIds: number[];
          includeUnmappedDistrict: boolean;
          isStaff: boolean;
      }
    | {
          kind: 'none';
          warehouseIds: [];
          includeUnmappedDistrict: false;
          isStaff: boolean;
      };

/**
 * Resolve fail-closed SBAC + RBAC access for Stock NTE monitoring.
 * - SuperUser / non-Staff without branch restriction -> all enabled warehouses + Lamongan district
 * - PEJABAT_BRANCH (Lamongan) -> scoped warehouseIds [1..5] + tif_district_lamongan_wh
 * - STAFF_GUDANG -> strictly mapped warehouseIds (TIF SO + SO CCAN sharing mapping_mas_wh)
 * - TEKNISI / TL_SA without warehouse assignment -> none (0 data, fail-closed)
 */
export function resolveNteWarehouseAccess(user: AuthorizationUser): NteWarehouseAccess {
    if (user.isSuperUser) {
        return {
            kind: 'all',
            warehouseIds: null,
            includeUnmappedDistrict: true,
            isStaff: false,
        };
    }

    if (!user.role && !user.roleKey) {
        return {
            kind: 'none',
            warehouseIds: [],
            includeUnmappedDistrict: false,
            isStaff: Boolean(user.isStaff),
        };
    }

    if (user.permissions !== undefined && !hasPermission(user, 'stock:view')) {
        return {
            kind: 'none',
            warehouseIds: [],
            includeUnmappedDistrict: false,
            isStaff: Boolean(user.isStaff),
        };
    }

    const scope = resolveWarehouseScope(user);
    if (scope.kind === 'none') {
        return {
            kind: 'none',
            warehouseIds: [],
            includeUnmappedDistrict: false,
            isStaff: Boolean(user.isStaff),
        };
    }

    if (scope.kind === 'all') {
        return {
            kind: 'all',
            warehouseIds: null,
            includeUnmappedDistrict: true,
            isStaff: false,
        };
    }

    const branch = user.scopeBoundary?.branch?.trim().toUpperCase() ?? null;
    const includeUnmappedDistrict = !user.isStaff && (!branch || branch === 'LAMONGAN');

    return {
        kind: 'scoped',
        warehouseIds: scope.ids,
        includeUnmappedDistrict,
        isStaff: Boolean(user.isStaff),
    };
}
