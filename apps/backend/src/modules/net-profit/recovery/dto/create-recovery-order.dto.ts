import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty, IsArray, IsInt, IsNumber, IsOptional, IsPositive, Max, Min, ValidateNested,
} from 'class-validator';
import { CheckoutAddressDto } from '../../../orders/dto/checkout-address.dto';

export class RecoveryOrderItemDto {
  @ApiProperty() @IsInt() productId!: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() variantId?: number | null;
  @ApiProperty() @IsInt() @IsPositive() @Max(10_000) quantity!: number;
  @ApiProperty() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitPrice!: number;
}

/** The abandoned cart as staff confirmed it: address, edited lines, delivery. */
export class CreateRecoveryOrderDto extends CheckoutAddressDto {
  @ApiProperty({ type: [RecoveryOrderItemDto] })
  @IsArray()
  @ArrayNotEmpty({ message: 'Add at least one product' })
  @ValidateNested({ each: true })
  @Type(() => RecoveryOrderItemDto)
  items!: RecoveryOrderItemDto[];

  // Required, 0 for free: the customer's SMS goes out the moment the order is
  // created, so a forgotten delivery charge would reach them as a wrong total.
  @ApiProperty({ description: 'Delivery charge the customer pays; 0 = free' })
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Enter the delivery charge (0 if free)' })
  @Min(0)
  shippingAmount!: number;
}
