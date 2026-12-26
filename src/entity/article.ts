import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  OneToMany,
  ManyToMany,
  JoinTable,
  Index,
  JoinColumn,
  ManyToOne,
} from 'typeorm';
import { Comment } from './comment';
import { ArticleTag } from './articleTag';
import { File } from './file';

@Entity()
export class Article {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column()
  title: string;

  @Column('text', {
    select: false,
    comment: '富文本',
  })
  content: string;

  @Index({ fulltext: true })
  @Column('text')
  text: string;

  @Column({
    default: 1,
    comment: '1-markdown、2-富文本',
  })
  render: number;

  @Column({
    type: 'double',
    default: 0,
  })
  views: number;

  @Column({
    type: 'double',
    default: 0,
  })
  commends: number;

  @Column({
    default: true,
  })
  isCommented: boolean;

  @Column({
    default: false,
  })
  isTop: boolean;

  @CreateDateColumn({
    type: 'timestamp',
  })
  createdAt: Date;

  // 更新时间交给列定义的 ON UPDATE CURRENT_TIMESTAMP(6)：TypeORM 给 @UpdateDateColumn 追加的
  // CURRENT_TIMESTAMP 不带精度，会把时间截到整秒、再次保存还会回退，同一秒内的连续保存
  // 无法区分（知识库同步靠它发现文章变化）。update: false 让保存语句不写这一列
  @Column({
    type: 'timestamp',
    update: false,
    default: () => 'CURRENT_TIMESTAMP(6)',
    onUpdate: 'CURRENT_TIMESTAMP(6)',
  })
  updatedAt: Date;

  @DeleteDateColumn({
    type: 'timestamp',
    select: false,
  })
  deletedAt: Date;

  // 知识库同步状态：四态由三列与 updatedAt 比较推导（见 kb-sync.service.ts），
  // 三列均为空即从未尝试
  @Column({
    type: 'timestamp',
    precision: 6,
    nullable: true,
    comment: '上次同步尝试对应的 updatedAt；空=从未尝试',
  })
  kbSyncedAt: Date | null;

  @Column({
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '在库正文 SHA-256；空=确认不在库',
  })
  kbHash: string | null;

  @Column({
    type: 'varchar',
    length: 500,
    nullable: true,
    comment: '文档级失败原因；非空则不自动重试',
  })
  kbError: string | null;

  @ManyToOne(() => File, {
    nullable: true,
  })
  @JoinColumn()
  cover: File;

  @OneToMany(() => Comment, comment => comment.article)
  comments: Comment[];

  @ManyToMany(() => ArticleTag, articleTag => articleTag.articles, {
    cascade: true,
  })
  @JoinTable()
  tags: ArticleTag[];
}
