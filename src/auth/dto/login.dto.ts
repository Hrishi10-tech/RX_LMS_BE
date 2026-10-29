import { Transform } from 'class-transformer';
import { IsEmail, IsString } from 'class-validator';

export class LoginDto {
  // Trimmed before validation. Pasting a credential out of an email or a chat
  // very often carries a leading or trailing space, and @IsEmail rejected that
  // with "email must be an email" — which reads like the address is wrong
  // rather than that there is an invisible character on the end of it.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  email!: string;

  // Deliberately NO @MinLength here. Login must not validate password FORMAT:
  //   - it turned a wrong-password attempt into a 400 validation error
  //     ("password must be longer than or equal to 6 characters") instead of the
  //     401 "Invalid email or password" the service raises, handing an attacker a
  //     different response shape and the length policy for free;
  //   - the 6 was stale anyway — the real policy is MinLength(8) everywhere a
  //     password is actually SET (create-user, update-user, reset-password), so
  //     this was enforcing a weaker rule that matched nothing;
  //   - and if the policy ever tightens, every existing user with a shorter
  //     password would get a confusing format error instead of being let in.
  // @IsString() still rejects a non-string body.
  //
  // Trimmed, like the email above. Every path that SETS a password now trims
  // it too (create-user, update-user, update-associate-finance,
  // reset-password), so no stored hash can contain a leading or trailing
  // space — which makes trimming here purely a rescue: it can match a
  // password that would otherwise fail, and can never fail one that would
  // otherwise match.
  //
  // The case it rescues is the common one. A credential pasted out of an
  // email or a chat message very often carries a space, and the field renders
  // dots, so the person cannot see why a password they were told is correct
  // keeps being refused. That is precisely what happened on v1: an account
  // created with a stray leading space locked its owner out until somebody
  // guessed that the space had to be typed.
  //
  // NOT trimmed here any more, and the paragraph above is why. That rescue was
  // safe only on an instance whose hashes were all written after the set paths
  // started trimming — "this deployment starts with fresh accounts, so no such
  // hash exists" was true of a fresh install and false of production, which was
  // upgraded in place and still carries v1 hashes. An account whose stored
  // password genuinely begins with a space could not be signed into at all:
  // the DTO stripped the space before the comparison ever ran, so the hash
  // could never match, whatever its owner typed.
  //
  // The trim now happens in the service, as a SECOND candidate after the value
  // as typed (see `login`). That keeps the rescue — a password pasted out of a
  // chat message with a stray space still works — without it being able to
  // lock anyone out, because the exact string the user typed is always tried
  // first.
  @IsString()
  password!: string;
}
