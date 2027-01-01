import {
  Body,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Text,
} from "@react-email/components";

export default function FrontEndChangedEmail({
  appName,
  change,
}: {
  appName: string;
  change: "deleted" | "restored";
}) {
  const title = `The front end of ${appName} was ${change}`;
  return (
    <Html>
      <Head />
      <Preview>{title}</Preview>
      <Body style={{ backgroundColor: "#f5f5f5", fontFamily: "sans-serif" }}>
        <Container
          style={{
            margin: "40px auto",
            maxWidth: "520px",
            backgroundColor: "#ffffff",
            padding: "32px",
          }}
        >
          <Heading style={{ fontSize: "22px" }}>{title}</Heading>
          <Text style={{ color: "#525252", lineHeight: "24px" }}>
            {change === "deleted"
              ? "Your products, orders and customers were not touched, and the site that is live stays online until you publish a new one. You can restore the deleted front end in Settings > Store."
              : "The front end that was in its place was kept, and can be restored in Settings > Store. Publish to put the restored one online."}
          </Text>
          <Text style={{ color: "#737373", fontSize: "12px" }}>
            If this was not you, change your password now.
          </Text>
        </Container>
      </Body>
    </Html>
  );
}
