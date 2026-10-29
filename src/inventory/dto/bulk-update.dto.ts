import { IsArray, IsObject, IsString } from 'class-validator';

/**
 * Body for POST /inventory/bulk-update — apply one field change to many items.
 * `data` is intentionally an OPEN object: the real allow-list of editable keys
 * (rackAddress, containerName, trayNumber, category, departmentId, isShared) is
 * enforced in the service, which strips anything else. Pinning a fixed shape
 * here would silently drop legitimate keys, so we only assert it's an object.
 */
export class BulkUpdateDto {
  @IsArray()
  @IsString({ each: true })
  itemIds!: string[];

  @IsObject()
  data!: Record<string, any>;
}
