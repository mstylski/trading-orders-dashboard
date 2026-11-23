import { IsNumber, IsPositive } from 'class-validator';

export class CloseOrderDto {
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  closePrice!: number;
}
