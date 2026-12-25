FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /app
COPY Cargo.* ./
# camada de dependências: só recompila quando o Cargo.toml/lock muda
RUN mkdir src && echo 'fn main(){}' > src/main.rs && cargo build --release --locked && rm -r src
COPY src src
COPY public public
RUN touch src/main.rs && cargo build --release --locked

FROM scratch
COPY --from=build /app/target/release/orbital-chat /orbital-chat
USER 65534:65534
EXPOSE 3000
ENTRYPOINT ["/orbital-chat"]
