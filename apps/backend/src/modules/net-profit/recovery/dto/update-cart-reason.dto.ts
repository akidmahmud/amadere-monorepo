import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, MaxLength, ValidateIf } from 'class-validator';

/**
 * The note on a deleted cart, edited in place from the trash tab's cell.
 *
 * Deliberately allows an empty string, unlike the old cancel flow which
 * demanded a reason: clearing a note someone typed by mistake is a normal
 * thing to want, and the service stores blank as null so "no reason" stays
 * one state rather than two.
 */
export class UpdateCartReasonDto {
  @ApiProperty({ description: 'Blank clears the reason' })
  @IsString()
  @MaxLength(500)
  reason!: string;
}

/** Assign a cart to a staff member; null unassigns. */
export class AssignCartDto {
  @ApiProperty({ nullable: true, description: 'Staff id, or null to unassign' })
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  assignedAdminId!: number | null;
}
