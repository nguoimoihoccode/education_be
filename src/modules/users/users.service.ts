import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Raw, Repository } from 'typeorm';
import * as bcrypt from 'bcryptjs';
import { CreateUserDto } from './dto/create-user.dto';
import { UserDto } from './dto/user.dto';
import { User } from './entities/user.entity';
import { UserRole } from '../../common/enums/roles.enum';
import { normalizeEmail } from '../../common/utils/email.util';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) {}

  async create(
    createUserDto: CreateUserDto,
    provider?: string,
    providerId?: string,
  ): Promise<UserDto> {
    const email = normalizeEmail(createUserDto.email);
    const existing = await this.findByEmail(email);
    if (existing) {
      throw new ConflictException('User with this email already exists');
    }

    const username = await this.generateUniqueUsername(email);
    const passwordHash = await bcrypt.hash(createUserDto.password, 10);
    const user = this.userRepository.create({
      email,
      passwordHash,
      username,
      provider: provider || 'email',
      providerId,
      roles: [UserRole.USER, UserRole.STUDENT], // Default roles for new users
      lastSeenAt: new Date(),
    });

    const savedUser = await this.userRepository.save(user);
    return this.toUserDto(savedUser);
  }

  async findByProviderId(providerId: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { providerId } });
  }

  async findByEmail(email: string): Promise<User | null> {
    const normalized = normalizeEmail(email);
    if (!normalized) {
      return null;
    }
    // LOWER() on purpose: rows created before emails were normalized still
    // carry their original casing. IDX_users_email_lower backs the expression,
    // and ILIKE would treat `_` and `%` in the address as wildcards.
    return this.userRepository.findOne({
      where: {
        email: Raw((alias) => `LOWER(${alias}) = :email`, {
          email: normalized,
        }),
      },
    });
  }

  async findByUsername(username: string): Promise<User | null> {
    return this.userRepository.findOne({
      where: { username: username.trim().toLowerCase() },
    });
  }

  async findById(id: number): Promise<UserDto> {
    const user = await this.userRepository.findOne({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return this.toUserDto(user);
  }

  async findEntityById(id: number): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  async updateRoles(userId: number, roles: UserRole[]): Promise<UserDto> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    user.roles = roles;
    const savedUser = await this.userRepository.save(user);
    return this.toUserDto(savedUser);
  }

  async promoteToTeacher(userId: number, bio?: string): Promise<UserDto> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Add teacher role if not present
    if (!user.roles.includes(UserRole.TEACHER)) {
      user.roles = [...user.roles, UserRole.TEACHER];
    }
    user.isTeacher = true;
    user.teacherBio = bio || user.teacherBio;

    const savedUser = await this.userRepository.save(user);
    return this.toUserDto(savedUser);
  }

  async verifyTeacher(userId: number): Promise<UserDto> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    user.teacherVerified = true;
    const savedUser = await this.userRepository.save(user);
    return this.toUserDto(savedUser);
  }

  async isUsernameTaken(
    username: string,
    excludeUserId?: number,
  ): Promise<boolean> {
    const candidate = username.trim().toLowerCase();
    if (!candidate) {
      return false;
    }

    const existing = await this.userRepository.findOne({
      where: { username: candidate },
    });

    return !!existing && existing.id !== excludeUserId;
  }

  async updateProfile(
    userId: number,
    changes: { name?: string; username?: string; avatar?: string },
  ): Promise<UserDto> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (changes.name !== undefined) {
      user.name = changes.name;
    }

    if (changes.avatar !== undefined) {
      user.avatar = changes.avatar;
    }

    if (changes.username !== undefined) {
      user.username = changes.username.trim().toLowerCase() || undefined;
    }

    const savedUser = await this.userRepository.save(user);
    return this.toUserDto(savedUser);
  }

  async updateAuthProfile(
    userId: number,
    changes: { displayName: string; phone?: string },
  ): Promise<User> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    user.name = changes.displayName.trim();
    if (changes.phone !== undefined) {
      user.phone = changes.phone.trim() || null;
    }

    return this.userRepository.save(user);
  }

  async updatePasswordHash(
    userId: number,
    passwordHash: string,
  ): Promise<void> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    await this.userRepository.update({ id: userId }, { passwordHash });
  }

  async touchLastSeen(userId: number): Promise<void> {
    await this.userRepository.update(
      { id: userId },
      { lastSeenAt: new Date() },
    );
  }

  async findEntityByIdForAuth(userId: number): Promise<User | null> {
    return this.userRepository.findOne({ where: { id: userId } });
  }

  toAuthUserResponse(user: User): {
    id: string;
    email: string;
    displayName: string;
    avatar: string | null;
    phone: string | null;
    roles: UserRole[];
    createdAt: string;
    updatedAt: string;
  } {
    return {
      id: String(user.id),
      email: user.email,
      displayName: user.name || user.email.split('@')[0],
      avatar: user.avatar || null,
      phone: user.phone || null,
      // ProtectedRoute gates school pages on user.roles; the JWT carries the
      // same list, so the auth response must expose it too (BUG-QT-02).
      roles: user.roles ?? [UserRole.USER],
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
    };
  }

  private toUserDto(user: User): UserDto {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      username: user.username,
      avatar: user.avatar,
      roles: user.roles,
      isTeacher: user.isTeacher,
      teacherVerified: user.teacherVerified,
      lastSeenAt: user.lastSeenAt,
    };
  }

  private async generateUniqueUsername(email: string): Promise<string> {
    const normalizedBase =
      email
        .split('@')[0]
        ?.trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '') || 'user';

    let candidate = normalizedBase;
    let suffix = 0;

    while (
      await this.userRepository.findOne({ where: { username: candidate } })
    ) {
      suffix += 1;
      candidate = `${normalizedBase}${suffix}`;
    }

    return candidate;
  }
}
