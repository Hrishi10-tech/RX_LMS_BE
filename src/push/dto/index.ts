import { IsIn, IsNotEmpty, IsObject, IsString, IsUrl, MaxLength, ValidateBy, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { isAllowedPushEndpoint } from '../push-endpoint.util';

/** Host allowlist for push endpoints — see isAllowedPushEndpoint for why. */
const IsPushServiceEndpoint = () =>
  ValidateBy({
    name: 'isPushServiceEndpoint',
    validator: {
      validate: (value: unknown) => isAllowedPushEndpoint(value),
      defaultMessage: () => 'endpoint must be a browser push-service URL',
    },
  });

class SubscriptionKeysDto {
  @IsString()
  @MaxLength(200)
  p256dh!: string;

  @IsString()
  @MaxLength(200)
  auth!: string;
}

export class SubscribePushDto {
  // The push-service URL for this browser. Validated as a URL so a junk value
  // can't be stored and then retried forever by the fan-out, and against the
  // known push-service hosts so it can't aim the server's POSTs anywhere else.
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  @MaxLength(2048)
  @IsPushServiceEndpoint()
  endpoint!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => SubscriptionKeysDto)
  keys!: SubscriptionKeysDto;
}

export class UnsubscribePushDto {
  @IsString()
  @MaxLength(2048)
  endpoint!: string;
}

/** A phone app install's FCM registration token (typically ~150-200 chars). */
export class RegisterFcmTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;

  @IsIn(['android', 'ios'])
  platform!: 'android' | 'ios';
}

export class UnregisterFcmTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;
}
